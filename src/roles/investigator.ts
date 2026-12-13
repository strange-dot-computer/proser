import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  FactCard,
  LlmClient,
  ProserConfig,
  ProserPaseoConfig,
  ScanSnapshot,
} from "../types.js";
import { upsertFactCard } from "../workspace/state.js";
import { extractJsonBlock } from "./prompts.js";
import { runCodeResearcher } from "./researcher.js";

const execFileAsync = promisify(execFile);

export type CommandExecutor = (
  command: string,
  args: string[],
  options: { cwd: string },
) => Promise<{ stdout: string; stderr: string }>;

const defaultExec: CommandExecutor = async (command, args, options) => {
  const res = await execFileAsync(command, args, {
    cwd: options.cwd,
    ...(command === "paseo" && args[0] === "run"
      ? { env: { ...process.env, PASEO_WORKSPACE_ID: undefined } }
      : {}),
    maxBuffer: 10 * 1024 * 1024,
  });
  return {
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
};

const FACT_CARD_OUTPUT_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    id: { type: "string" },
    question: { type: "string" },
    answer: { type: "string" },
    userFacingSnippet: { type: "string" },
    provenance: { type: "array", items: { type: "string" } },
  },
  required: ["id", "question", "answer", "provenance"],
});

export type PaseoDelegationAccess = "read_only" | "write";

function buildReadOnlyInvestigationPrompt(question: string): string {
  return [
    "You are a read-only codebase researcher answering a factual question about this repository.",
    "Do not edit, create, or delete files, and do not run mutating git commands.",
    "Inspect the relevant source files, tests, configs, and docs to give an accurate, concrete answer covering observable behavior, exact commands, flags, environment variables, defaults, exports, and constraints.",
    "Include a minimal runnable code or command snippet in `userFacingSnippet` whenever it clarifies the answer, and list every inspected file path in `provenance`.",
    "Focus on user-visible behavior and real technical constraints unless the question explicitly asks about internal implementation details.",
    "",
    `Question: ${question}`,
    "",
    "Return ONLY a valid JSON object matching:",
    '{"id":"kebab-case-id","question":"<question>","answer":"<concise factual summary>","userFacingSnippet":"<optional minimal runnable snippet>","provenance":["relative/path.ts"]}',
  ].join("\n");
}

function buildWriteDelegationPrompt(task: string): string {
  return [
    "Complete the requested coding, build, test, or git task in this repository.",
    "Scope your changes strictly to the requested task, and do not rewrite documentation prose unless the task explicitly asks for it.",
    "",
    `Task: ${task}`,
    "",
    "Return a concise factual summary of what changed, files touched, verification results, and any commit hashes or PR links.",
  ].join("\n");
}

function makeSlugId(question: string): string {
  return (
    question
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "fact"
  );
}

function parseFactCardFromText(
  rawText: string,
  question: string,
  commitSha: string | null,
): FactCard {
  const trimmed = rawText.trim();

  // Paseo --json may wrap the final message inside an envelope object (e.g. { output, result, response, message }).
  const candidates: string[] = [trimmed];
  try {
    const outer = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof outer.answer === "string" && typeof outer.id === "string") {
      return {
        id: outer.id,
        question: typeof outer.question === "string" ? outer.question : question,
        answer: outer.answer,
        ...(typeof outer.userFacingSnippet === "string" && outer.userFacingSnippet
          ? { userFacingSnippet: outer.userFacingSnippet }
          : {}),
        provenance: Array.isArray(outer.provenance)
          ? outer.provenance.map(String)
          : [],
        commitSha,
        updatedAt: new Date().toISOString(),
      };
    }
    for (const key of ["output", "result", "response", "text", "lastMessage", "message"]) {
      const val = outer[key];
      if (typeof val === "string" && val.trim()) {
        candidates.unshift(val.trim());
      } else if (val && typeof val === "object") {
        const obj = val as Record<string, unknown>;
        if (typeof obj.answer === "string") {
          candidates.unshift(JSON.stringify(obj));
        } else if (typeof obj.content === "string") {
          candidates.unshift(obj.content);
        }
      }
    }
  } catch {
    // Plain text or markdown-fenced JSON
  }

  for (const candidate of candidates) {
    try {
      const parsed = extractJsonBlock<{
        id?: string;
        question?: string;
        answer?: string;
        userFacingSnippet?: string;
        provenance?: string[];
      }>(candidate);
      if (parsed && typeof parsed.answer === "string" && parsed.answer.trim()) {
        return {
          id: parsed.id?.trim() || makeSlugId(question),
          question: parsed.question?.trim() || question,
          answer: parsed.answer.trim(),
          ...(parsed.userFacingSnippet?.trim()
            ? { userFacingSnippet: parsed.userFacingSnippet.trim() }
            : {}),
          provenance: Array.isArray(parsed.provenance)
            ? parsed.provenance.map(String)
            : [],
          commitSha,
          updatedAt: new Date().toISOString(),
        };
      }
    } catch {
      // Try next candidate
    }
  }

  return {
    id: makeSlugId(question),
    question,
    answer: candidates[0] || "(no response from coding agent investigator)",
    provenance: [],
    commitSha,
    updatedAt: new Date().toISOString(),
  };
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

function readPaseoResponse(envelope: Record<string, unknown>): string | undefined {
  for (const key of ["output", "result", "response", "text", "lastMessage", "message"]) {
    const value = envelope[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (value && typeof value === "object") {
      const message = value as Record<string, unknown>;
      if (typeof message.answer === "string") return JSON.stringify(message);
      for (const content of [message.content, message.text]) {
        if (typeof content === "string" && content.trim()) return content.trim();
      }
    }
  }
  return undefined;
}

export async function runPaseoDelegation(params: {
  repoRoot: string;
  question: string;
  access?: PaseoDelegationAccess;
  title?: string;
  paseoConfig?: ProserPaseoConfig;
  structuredFactCard?: boolean;
  commitSha?: string | null;
  exec?: CommandExecutor;
}): Promise<{ rawOutput: string; factCard: FactCard; access: PaseoDelegationAccess }> {
  const exec = params.exec ?? defaultExec;
  const cfg = params.paseoConfig ?? {};
  const repoRoot = path.resolve(params.repoRoot);
  const cwd = { cwd: repoRoot };
  const hostArgs = cfg.host ? ["--host", cfg.host] : [];
  const provider = cfg.provider?.trim() || (await discoverPaseoProvider(exec, repoRoot, hostArgs));
  if (provider.split("/")[0].toLowerCase() === "proser") {
    throw new Error('Choose a coding provider for Paseo delegation. The "proser" provider would delegate to itself.');
  }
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
  const access: PaseoDelegationAccess = params.access ?? "read_only";
  const structured =
    params.structuredFactCard !== undefined
      ? params.structuredFactCard
      : access === "read_only";

  const prompt =
    access === "write"
      ? buildWriteDelegationPrompt(params.question)
      : structured
        ? buildReadOnlyInvestigationPrompt(params.question)
        : [
            "You are a read-only codebase researcher answering a factual question about this repository.",
            "Do not modify any files or run mutating git commands.",
            "",
            params.question,
          ].join("\n");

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

  args.push("--provider", provider);
  if (cfg.model) args.push("--model", cfg.model);
  if (cfg.thinking) args.push("--thinking", cfg.thinking);
  if (cfg.mode) args.push("--mode", cfg.mode);
  if (cfg.workspace) args.push("--workspace", cfg.workspace);
  args.push(...hostArgs);
  if (cfg.waitTimeout) args.push("--wait-timeout", cfg.waitTimeout);
  if (structured) {
    args.push("--output-schema", FACT_CARD_OUTPUT_SCHEMA);
  }
  args.push(`${workspaceHeader}\nRun this task only in ${repoRoot}. Stop if the active directory differs.\n\n${prompt}`);

  const { stdout } = await exec("paseo", args, cwd);
  const envelope = jsonObject(stdout);
  let rawOutput = stdout.trim();
  if (envelope && typeof envelope.agentId === "string" && typeof envelope.answer !== "string") {
    const response = readPaseoResponse(envelope);
    if (response) {
      rawOutput = response;
    } else {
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
  }
  const factCard = parseFactCardFromText(rawOutput, params.question, params.commitSha ?? null);
  return { rawOutput, factCard, access };
}

export async function runInvestigator(params: {
  repoRoot: string;
  docSlug: string;
  question: string;
  config: ProserConfig;
  scan: ScanSnapshot | null;
  llm?: LlmClient;
  exec?: CommandExecutor;
}): Promise<FactCard> {
  const invType = params.config.investigator?.type ?? "pi-ai";
  const commitSha = params.scan?.gitHead ?? null;

  if (invType === "paseo") {
    const mergedPaseo: ProserPaseoConfig = {
      ...(params.config.paseo ?? {}),
      ...(params.config.investigator?.paseo ?? {}),
    };
    const { factCard } = await runPaseoDelegation({
      repoRoot: params.repoRoot,
      question: params.question,
      paseoConfig: mergedPaseo,
      structuredFactCard: true,
      commitSha,
      exec: params.exec,
    });
    await upsertFactCard(params.repoRoot, params.docSlug, factCard);
    return factCard;
  }

  if (invType === "command") {
    const cmdTemplate = params.config.investigator?.command;
    if (!cmdTemplate || cmdTemplate.length === 0) {
      throw new Error(
        'investigator.type is "command" but investigator.command is empty in .proser/config.json.',
      );
    }
    const exec = params.exec ?? defaultExec;
    const prompt = buildReadOnlyInvestigationPrompt(params.question);
    const [bin, ...rawArgs] = cmdTemplate;
    let substituted = false;
    const args = rawArgs.map((arg) => {
      if (arg.includes("{prompt}") || arg.includes("{question}")) {
        substituted = true;
        return arg
          .replace(/\{prompt\}/g, prompt)
          .replace(/\{question\}/g, params.question);
      }
      return arg;
    });
    if (!substituted) {
      args.push(prompt);
    }
    const { stdout } = await exec(bin, args, { cwd: params.repoRoot });
    const factCard = parseFactCardFromText(stdout, params.question, commitSha);
    await upsertFactCard(params.repoRoot, params.docSlug, factCard);
    return factCard;
  }

  if (!params.llm) {
    throw new Error('investigator.type "pi-ai" requires an LlmClient instance.');
  }

  return runCodeResearcher({
    repoRoot: params.repoRoot,
    docSlug: params.docSlug,
    question: params.question,
    config: params.config,
    scan: params.scan,
    llm: params.llm,
  });
}
