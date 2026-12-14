import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import type {
  FactCard,
  LlmClient,
  PiDelegationModel,
  ProserConfig,
  ProserSubagentTargetConfig,
  ScanSnapshot,
} from "../types.js";
import { createFactCard, upsertFactCard } from "../workspace/state.js";
import { runCodeResearcher } from "./researcher.js";

export type CommandExecutor = (
  command: string,
  args: string[],
  options: { cwd: string },
) => Promise<{ stdout: string; stderr: string }>;

const defaultExec: CommandExecutor = (command, args, options) => new Promise((resolve, reject) => {
  const child = spawn(command, args, {
    cwd: options.cwd,
    ...(command === "paseo" && args[0] === "run"
      ? { env: { ...process.env, PASEO_WORKSPACE_ID: undefined } }
      : {}),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const maxBuffer = 10 * 1024 * 1024;
  let bufferExceeded = false;
  const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };

  child.once("error", reject);
  for (const stream of ["stdout", "stderr"] as const) {
    let size = 0;
    child[stream].on("data", (chunk: Buffer) => {
      if (bufferExceeded) return;
      size += chunk.length;
      if (size > maxBuffer) {
        bufferExceeded = true;
        child.kill("SIGKILL");
        reject(Object.assign(new Error(`${command} exceeded the 10 MB ${stream} limit.`), {
          code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        }));
        return;
      }
      output[stream].push(chunk);
    });
  }
  child.once("close", (code, signal) => {
    if (bufferExceeded) return;
    const stdout = Buffer.concat(output.stdout).toString("utf8");
    const stderr = Buffer.concat(output.stderr).toString("utf8");
    if (code !== 0) {
      const reason = signal ? `signal ${signal}` : `exit code ${code}`;
      const detail = stderr.trim();
      reject(Object.assign(new Error(`${command} failed with ${reason}${detail ? `: ${detail}` : ""}`), {
        code, signal, stdout, stderr,
      }));
      return;
    }
    resolve({ stdout, stderr });
  });
});

export type DelegationAccess = "read_only" | "write";

function delegationPrompt(task: string, access: DelegationAccess): string {
  if (access === "read_only") return [
    "Explore this repository and reply in clear, grounded Markdown.",
    "Do not edit, create, or delete files, and do not run mutating git commands.",
    "Cite relevant file paths and include minimal runnable examples when they clarify the answer.",
    "",
    task,
  ].join("\n");
  return [
    "Handle this engineering task in the repository using your normal coding tools and skills.",
    "Keep changes scoped to the task and leave documentation prose edits to the editorial workflow unless the task specifically asks for them.",
    "",
    task,
    "",
    "Reply in Markdown with what changed, files touched, verification results, and any commit hashes or PR links.",
  ].join("\n");
}

function assertCodingProvider({ provider, model }: PiDelegationModel): void {
  if (provider?.trim().split("/")[0].toLowerCase() === "proser" || /^proser\//i.test(model?.trim() ?? "")) {
    throw new Error('Choose a coding provider for delegation. The "proser" provider would delegate to itself.');
  }
}

function modelArgs({ provider, model, thinking }: PiDelegationModel): string[] {
  return [
    ...(provider ? ["--provider", provider] : []),
    ...(model ? ["--model", model] : []),
    ...(thinking ? ["--thinking", thinking] : []),
  ];
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // A coding agent can also reply in plain text.
  }
  return undefined;
}

const providerPriority = ["codex", "claude", "antigravity", "pi"];
const providerCache = new WeakMap<CommandExecutor, Map<string, Promise<string>>>();

function discoverPaseoProvider(
  exec: CommandExecutor,
  cwd: string,
  hostArgs: string[],
): Promise<string> {
  const cache = providerCache.get(exec) ?? new Map<string, Promise<string>>();
  providerCache.set(exec, cache);
  const key = JSON.stringify(hostArgs);
  const cached = cache.get(key);
  if (cached) return cached;
  const discovery = exec("paseo", ["provider", "ls", "--json", ...hostArgs], { cwd })
    .then(({ stdout }) => {
      const providers = JSON.parse(stdout) as Array<{
        provider: string;
        enabled: boolean | string;
        status?: string;
      }>;
      const provider = providerPriority.find((name) =>
        providers.some((row) =>
          row.provider === name &&
          (row.enabled === true || row.enabled === "Enabled") &&
          (row.status === undefined || row.status === "available" || row.status === "ready"),
        ),
      );
      if (!provider) {
        throw new Error("No enabled Paseo coding provider is available. Enable codex, claude, antigravity, or pi, or configure a provider explicitly.");
      }
      return provider;
    })
    .catch((error: unknown) => {
      cache.delete(key);
      throw error;
    });
  cache.set(key, discovery);
  return discovery;
}

function messageText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const message = value as Record<string, unknown>;
  if (message.role !== undefined && message.role !== "assistant") return undefined;
  if (Array.isArray(message.content)) {
    const text = message.content.flatMap((part) =>
      part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n").trim();
    return text || undefined;
  }
  return messageText(message.content) ?? messageText(message.text);
}

function envelopeText(envelope: Record<string, unknown>): string | undefined {
  for (const key of ["output", "result", "response", "lastMessage", "message", "text"]) {
    const text = messageText(envelope[key]);
    if (text) return text;
  }
  return messageText(envelope);
}

function parsePiOutput(stdout: string, repoRoot: string): { rawOutput: string; provenance: string[] } {
  const whole = jsonObject(stdout);
  const events = whole ? [whole] : stdout.split(/\r?\n/).map(jsonObject).filter((event) => event !== undefined);
  const reads = new Map<unknown, string>();
  const provenance = new Set<string>();
  let rawOutput: string | undefined;
  let isEventStream = false;
  for (const event of events) {
    if (typeof event.type === "string" && /^(?:session$|agent_|turn_|message_|tool_execution_)/.test(event.type)) {
      isEventStream = true;
    }
    if (event.type === "tool_execution_start" && event.toolName === "read") {
      const args = event.args as { path?: unknown } | undefined;
      if (typeof args?.path === "string") reads.set(event.toolCallId, args.path);
    } else if (event.type === "tool_execution_end" && event.isError === false) {
      const file = reads.get(event.toolCallId);
      if (file) {
        const relative = path.relative(repoRoot, path.resolve(repoRoot, file));
        if (relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
          provenance.add(relative.split(path.sep).join("/"));
        }
      }
    }

    const messages = event.type === "message_end" ? [event.message]
      : Array.isArray(event.messages) ? event.messages : [];
    for (const message of messages) {
      if (message?.role !== "assistant") continue;
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw new Error(message.errorMessage || `Pi delegation ${message.stopReason}.`);
      }
      if (message.stopReason !== "toolUse") rawOutput = messageText(message);
    }
    if (whole && !["message_end", "agent_end"].includes(String(event.type))) {
      rawOutput = envelopeText(event) ?? rawOutput;
    }
  }
  return { rawOutput: requireReply(rawOutput ?? (isEventStream ? "" : stdout), "Pi"), provenance: [...provenance] };
}

function requireReply(text: string, backend: string): string {
  const reply = text.trim();
  if (!reply) throw new Error(`${backend} delegation completed without an assistant reply.`);
  return reply;
}

export async function runPiDelegation(params: PiDelegationModel & {
  repoRoot: string;
  prompt: string;
  access: DelegationAccess;
  exec?: CommandExecutor;
}): Promise<{ rawOutput: string; provenance: string[] }> {
  assertCodingProvider(params);
  const repoRoot = path.resolve(params.repoRoot);
  const args = ["--print", "--no-session", "--mode", "json"];
  if (params.access === "read_only") {
    // Pi keeps MCP tools active by default even with a built-in tool allowlist.
    args.push("--tools", "read,grep,find,ls", "--exclude-tools",
      "mcp__*,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource");
  }
  args.push(...modelArgs(params), "--", delegationPrompt(params.prompt, params.access));
  const { stdout } = await (params.exec ?? defaultExec)("pi", args, { cwd: repoRoot });
  return parsePiOutput(stdout, repoRoot);
}

export async function runPaseoDelegation(params: {
  repoRoot: string;
  question: string;
  access?: DelegationAccess;
  title?: string;
  paseoConfig?: ProserSubagentTargetConfig;
  exec?: CommandExecutor;
}): Promise<{ rawOutput: string }> {
  const exec = params.exec ?? defaultExec;
  const cfg = params.paseoConfig ?? {};
  const repoRoot = path.resolve(params.repoRoot);
  const cwd = { cwd: repoRoot };
  const hostArgs = cfg.host ? ["--host", cfg.host] : [];
  const provider = cfg.provider?.trim() || (await discoverPaseoProvider(exec, repoRoot, hostArgs));
  assertCodingProvider({ ...cfg, provider });
  if (cfg.workspace) {
    const { stdout } = await exec("paseo", ["workspace", "ls", "--background", "--json", ...hostArgs], cwd);
    const workspaces = JSON.parse(stdout) as Array<{ workspaceId: string; cwd: string }>;
    const workspace = workspaces.find((entry) => entry.workspaceId === cfg.workspace);
    const canonical = (directory: string) => realpath(directory).catch(() => path.resolve(directory));
    if (!workspace?.cwd || await canonical(workspace.cwd) !== await canonical(repoRoot)) {
      throw new Error(`Paseo workspace "${cfg.workspace}" does not match the active workspace ${repoRoot}.`);
    }
  }
  const branch = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd)
    .then(({ stdout }) => stdout.trim() || "unknown", () => "unknown");
  const workspaceHeader = `[workspace: ${repoRoot} @ ${branch}]`;
  const access = params.access ?? "read_only";
  const prompt = delegationPrompt(params.question, access);

  const defaultTitle =
    access === "write" ? "Proser delegated coding task" : "Proser read-only investigation";

  const args: string[] = [
    "run",
    "--cwd",
    repoRoot,
    "--title",
    params.title ?? defaultTitle,
    "--json",
  ];

  args.push(...modelArgs({ ...cfg, provider }));
  if (cfg.mode) args.push("--mode", cfg.mode);
  if (cfg.workspace) args.push("--workspace", cfg.workspace);
  args.push(...hostArgs);
  if (cfg.waitTimeout) args.push("--wait-timeout", cfg.waitTimeout);
  args.push(`${workspaceHeader}\nRun this task only in ${repoRoot}. Stop if the active directory differs.\n\n${prompt}`);

  const { stdout } = await exec("paseo", args, cwd);
  const envelope = jsonObject(stdout);
  let rawOutput = envelope ? envelopeText(envelope) : undefined;
  if (envelope && typeof envelope.agentId === "string" && !rawOutput) {
    if (envelope.status !== "completed") {
      throw new Error(`Paseo agent ${envelope.agentId} did not complete (status: ${envelope.status ?? "unknown"}).`);
    }
    const logs = await exec(
      "paseo",
      ["logs", envelope.agentId, "--json", "--filter", "assistant_message", ...hostArgs],
      cwd,
    );
    const items = jsonObject(logs.stdout)?.items;
    const reply = Array.isArray(items)
      ? items.findLast((item) =>
          item?.type === "assistant_message" && typeof item.text === "string" && item.text.trim(),
        )
      : undefined;
    if (!reply) throw new Error(`Paseo agent ${envelope.agentId} completed without an assistant reply.`);
    rawOutput = reply.text.trim();
  }
  return { rawOutput: requireReply(rawOutput ?? stdout, "Paseo") };
}

export function getPaseoEnvOverride(): true | undefined {
  const value = process.env.PROSER_ENABLE_PASEO;
  return value === "1" || value === "true" ? true : undefined;
}

function resolveSubagentType(
  target: ProserSubagentTargetConfig,
  paseoOverride: boolean | undefined = getPaseoEnvOverride(),
): NonNullable<ProserSubagentTargetConfig["type"]> {
  if (paseoOverride) return "paseo";
  if (target.type && !(target.type === "paseo" && paseoOverride === false)) return target.type;
  return target.command?.length ? "command" : "pi";
}

export function resolveCodingAgentBackend(config: ProserConfig, paseoOverride?: boolean): "paseo" | "pi" | "command" {
  const target = { ...config.subagents, ...config.subagents?.coding };
  const type = resolveSubagentType(target, paseoOverride);
  return type === "pi-ai" ? "pi" : type;
}

export function resolveExplorationBackend(config: ProserConfig, paseoOverride?: boolean) {
  return resolveSubagentType({ ...config.subagents, ...config.subagents?.exploration }, paseoOverride);
}

async function runDelegationCommand(params: {
  repoRoot: string;
  prompt: string;
  access: DelegationAccess;
  command: string[] | undefined;
  exec?: CommandExecutor;
}): Promise<{ rawOutput: string }> {
  const [bin, ...template] = params.command ?? [];
  if (!bin) throw new Error("The delegation command is empty in .proser/config.json.");
  const prompt = delegationPrompt(params.prompt, params.access);
  let substituted = false;
  const args = template.map((arg) => arg.replace(/\{(prompt|question|task)\}/g, (_, key: string) => {
    substituted = true;
    return key === "prompt" ? prompt : params.prompt;
  }));
  if (!substituted) args.push(prompt);
  const { stdout } = await (params.exec ?? defaultExec)(bin, args, { cwd: params.repoRoot });
  return { rawOutput: requireReply(stdout, "Command") };
}

export async function runCodingAgent(params: {
  repoRoot: string;
  prompt: string;
  access: DelegationAccess;
  config: ProserConfig;
  backend: ReturnType<typeof resolveCodingAgentBackend>;
  modelOverride?: PiDelegationModel;
  exec?: CommandExecutor;
}): Promise<{ rawOutput: string }> {
  const { config, backend, modelOverride } = params;
  const target = { ...config.subagents, ...config.subagents?.coding };
  assertCodingProvider(modelOverride ?? {});
  if (backend === "paseo") {
    return runPaseoDelegation({
      ...params, question: params.prompt, paseoConfig: { ...target, ...modelOverride },
    });
  }
  if (backend === "command") return runDelegationCommand({ ...params, command: target.command });
  return runPiDelegation({ ...params, ...target, ...modelOverride });
}

export async function runInvestigator(params: {
  repoRoot: string;
  docSlug: string;
  question: string;
  config: ProserConfig;
  scan: ScanSnapshot | null;
  llm?: LlmClient;
  exec?: CommandExecutor;
  paseoOverride?: boolean;
}): Promise<FactCard> {
  const { config, question, repoRoot, docSlug } = params;
  const target = { ...config.subagents, ...config.subagents?.exploration };
  const type = resolveExplorationBackend(config, params.paseoOverride);
  const runBuiltIn = () => {
    if (!params.llm) throw new Error("Built-in exploration requires an LlmClient instance.");
    return runCodeResearcher({ ...params, llm: params.llm, modelOverride: target });
  };
  if (type === "pi-ai") return runBuiltIn();

  let response: { rawOutput: string; provenance?: string[] };
  if (type === "paseo") {
    response = await runPaseoDelegation({
      ...params, access: "read_only", paseoConfig: target,
    });
  } else if (type === "command") {
    response = await runDelegationCommand({ ...params, prompt: question, access: "read_only", command: target.command });
  } else {
    try {
      response = await runPiDelegation({
        ...params, prompt: question, access: "read_only",
        provider: target.provider ?? config.roles.researcher?.provider ?? config.defaults.provider,
        model: target.model ?? config.roles.researcher?.model ?? config.defaults.model,
        thinking: target.thinking ?? config.roles.researcher?.reasoning,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !params.llm) throw error;
      return runBuiltIn();
    }
  }
  const card = createFactCard(question, response.rawOutput, response.provenance ?? [], params.scan?.gitHead ?? null);
  await upsertFactCard(repoRoot, docSlug, card);
  return card;
}
