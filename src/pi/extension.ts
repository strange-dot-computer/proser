import path from "node:path";
import {
  clampThinkingLevel,
  type AssistantMessage,
  type Context,
  type Message,
  type ThinkingLevel,
  type Tool,
} from "@earendil-works/pi-ai";
import { PiAiClient } from "../llm/pi-ai-client.js";
import { lintPlan } from "../plan/linter.js";
import { runBlindColdReader } from "../roles/cold-reader.js";
import { runEditorialCritic } from "../roles/critic.js";
import { runInvestigator, runPaseoDelegation, type CommandExecutor } from "../roles/investigator.js";
import { buildInteractiveCuratorPrompt } from "../roles/prompts.js";
import { runZeroContextWriter } from "../roles/writer.js";
import { runStaticScan } from "../scanner/static-scanner.js";
import type {
  LlmClient,
  LlmMessage,
  LlmRequest,
  LlmResponse,
  LlmToolCall,
  ProserConfig,
  ReasoningEffort,
  WriterLifecycleMode,
} from "../types.js";
import {
  loadConfig,
  resolveDocEntry,
  resolveLayeredGuides,
  resolvePlanLintOptions,
  resolveStaticScanOptions,
} from "../workspace/config.js";
import { createSimpleDiff, readTextIfExists, sha256, writeFileAtomic } from "../workspace/fs.js";
import { loadState, saveScanSnapshot, saveState, saveVerdicts, loadVerdicts } from "../workspace/state.js";

export interface PiToolResult {
  content: Array<{ type: "text"; text: string }>;
  details?: Record<string, unknown>;
}

export interface PiToolDefinitionLike {
  name: string;
  label?: string;
  description: string;
  defaultActive?: boolean;
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: PiToolResult) => void) | undefined,
    ctx: PiExtensionContextLike,
  ) => Promise<PiToolResult>;
}

export interface PiCommandDefinitionLike {
  description: string;
  handler: (args: string, ctx: PiExtensionContextLike) => Promise<void> | void;
}

export interface PiModelLike {
  id: string;
  provider: string;
  api: AssistantMessage["api"];
  reasoning?: boolean;
}

export interface PiModelRegistryLike {
  find(provider: string, modelId: string): PiModelLike | undefined;
  streamSimple(
    model: PiModelLike,
    context: Context,
    options?: Record<string, unknown>,
  ): { result(): Promise<AssistantMessage> };
}

export interface PiExtensionContextLike {
  cwd: string;
  model?: PiModelLike;
  modelRegistry?: PiModelRegistryLike;
  ui?: {
    notify?: (message: string, level?: "info" | "warning" | "error") => void;
    setStatus?: (id: string, text: string | undefined) => void;
  };
}

export interface PiExtensionApiLike {
  on: (event: string, handler: (event: any, ctx: PiExtensionContextLike) => any) => void;
  registerTool: (definition: PiToolDefinitionLike) => void;
  registerCommand: (name: string, definition: PiCommandDefinitionLike) => void;
  setActiveTools: (names: string[]) => void;
  getActiveTools: () => string[];
  sendUserMessage?: (content: string) => void;
}

export interface ProserPiExtensionOptions {
  defaultRepoRoot?: string;
  defaultDoc?: string;
  enablePaseo?: boolean;
  llmOverride?: LlmClient;
  execOverride?: CommandExecutor;
}

const CORE_PROSER_TOOLS = [
  "proser_read_doc",
  "proser_read_peer_doc",
  "proser_read_plan",
  "proser_write_plan",
  "proser_investigate_code",
  "proser_dispatch_writer",
  "proser_critique_doc",
];

function toPiMessages(
  messages: LlmMessage[],
  provider: string,
  modelId: string,
  api: AssistantMessage["api"],
): Message[] {
  const result: Message[] = [];
  const now = Date.now();
  for (const msg of messages) {
    if (msg.role === "user") {
      result.push({ role: "user", content: msg.content, timestamp: msg.timestamp ?? now });
    } else if (msg.role === "assistant") {
      const content: AssistantMessage["content"] = [];
      if (msg.content) content.push({ type: "text", text: msg.content });
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          content.push({
            type: "toolCall",
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments as Record<string, never>,
            ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
          });
        }
      }
      result.push({
        role: "assistant",
        content,
        api,
        provider,
        model: modelId,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: msg.toolCalls && msg.toolCalls.length > 0 ? "toolUse" : "stop",
        timestamp: msg.timestamp ?? now,
      });
    } else if (msg.role === "toolResult") {
      result.push({
        role: "toolResult",
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        content: [{ type: "text", text: msg.content }],
        isError: Boolean(msg.isError),
        timestamp: msg.timestamp ?? now,
      });
    }
  }
  return result;
}

function mapReasoning(
  effort: ReasoningEffort,
  model: { reasoning?: boolean },
): ThinkingLevel | undefined {
  if (effort === "none" || !model.reasoning) return undefined;
  return effort;
}

/**
 * Bridges Pi's authenticated ModelRegistry (including google-ai-ultra OAuth) into Proser's LlmClient,
 * falling back to standalone PiAiClient for providers configured only outside Pi.
 */
function createPiAwareLlmClient(ctx: PiExtensionContextLike, fallback: PiAiClient): LlmClient {
  return {
    async complete(request: LlmRequest): Promise<LlmResponse> {
      const registry = ctx.modelRegistry;
      const model = registry?.find(request.provider, request.model);
      if (!registry || !model) {
        return fallback.complete(request);
      }

      const piTools: Tool[] | undefined =
        request.tools && request.tools.length > 0
          ? request.tools.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            }))
          : undefined;

      const context: Context = {
        systemPrompt: request.systemPrompt,
        messages: toPiMessages(request.messages, request.provider, request.model, model.api),
        ...(piTools ? { tools: piTools } : {}),
      };

      const options: Record<string, unknown> = {};
      const mapped = mapReasoning(request.reasoning, model);
      if (mapped) {
        const clamped = clampThinkingLevel(model as any, mapped);
        if (clamped !== "off") {
          options.reasoning = clamped;
        }
      }
      if (request.maxTokens !== undefined) options.maxTokens = request.maxTokens;
      if (request.temperature !== undefined) options.temperature = request.temperature;

      const response = await registry.streamSimple(model, context, options).result();
      if (response.stopReason === "error") {
        throw new Error(
          `LLM request failed for role "${request.role}" (${request.provider}/${request.model}): ${response.errorMessage ?? "unknown error"}`,
        );
      }

      const textParts: string[] = [];
      const toolCalls: LlmToolCall[] = [];
      for (const block of response.content) {
        if (block.type === "text") {
          textParts.push(block.text);
        } else if (block.type === "toolCall") {
          toolCalls.push({
            id: block.id,
            name: block.name,
            arguments: (block.arguments ?? {}) as Record<string, unknown>,
            ...(block.thoughtSignature ? { thoughtSignature: block.thoughtSignature } : {}),
          });
        }
      }

      return {
        text: textParts.join("\n").trim(),
        toolCalls,
        stopReason: response.stopReason,
        usage: {
          input: response.usage.input,
          output: response.usage.output,
          totalTokens: response.usage.totalTokens,
        },
      };
    },
  };
}

function applyActivePiModelDefaults(
  config: ProserConfig,
  ctx: PiExtensionContextLike,
): ProserConfig {
  if (!ctx.model || (config.defaults.provider && config.defaults.model)) {
    return config;
  }
  return {
    ...config,
    defaults: {
      provider: config.defaults.provider ?? ctx.model.provider,
      model: config.defaults.model ?? ctx.model.id,
    },
  };
}

function resolveSafeRepoFile(repoRoot: string, relPath: string): string {
  const absRoot = path.resolve(repoRoot);
  const absTarget = path.resolve(absRoot, relPath);
  if (absTarget !== absRoot && !absTarget.startsWith(`${absRoot}${path.sep}`)) {
    throw new Error(`Path "${relPath}" escapes repository root.`);
  }
  return absTarget;
}

export function registerProserPiExtension(
  pi: PiExtensionApiLike,
  options?: ProserPiExtensionOptions,
): void {
  const fallbackClient = new PiAiClient();
  let activeDocOverride: string | undefined = options?.defaultDoc ?? process.env.PROSER_DOC;
  let paseoEnabledOverride: boolean | undefined =
    options?.enablePaseo ??
    (process.env.PROSER_ENABLE_PASEO === "1" || process.env.PROSER_ENABLE_PASEO === "true"
      ? true
      : undefined);

  const getRepoRoot = (ctx: PiExtensionContextLike): string =>
    path.resolve(options?.defaultRepoRoot ?? process.env.PROSER_REPO_ROOT ?? ctx.cwd);

  const resolveActive = async (ctx: PiExtensionContextLike, explicitDoc?: string) => {
    const repoRoot = getRepoRoot(ctx);
    const rawConfig = await loadConfig(repoRoot);
    const config = applyActivePiModelDefaults(rawConfig, ctx);
    const firstRegistered = Object.keys(config.docs)[0];
    const docArg = explicitDoc ?? activeDocOverride ?? firstRegistered ?? "README.md";
    const { slug, entry } = resolveDocEntry(config, docArg);
    const paseoEnabled =
      paseoEnabledOverride ??
      Boolean(config.paseo?.enabled || config.investigator?.type === "paseo");
    return { repoRoot, config, slug, entry, paseoEnabled };
  };

  const syncActiveTools = (paseoEnabled: boolean) => {
    const tools = paseoEnabled
      ? [...CORE_PROSER_TOOLS, "proser_delegate_paseo"]
      : [...CORE_PROSER_TOOLS];
    pi.setActiveTools(tools);
  };

  const getLlm = (ctx: PiExtensionContextLike): LlmClient =>
    options?.llmOverride ?? createPiAwareLlmClient(ctx, fallbackClient);

  pi.on("session_start", async (_event, ctx) => {
    const { entry, paseoEnabled } = await resolveActive(ctx);
    syncActiveTools(paseoEnabled);
    ctx.ui?.setStatus?.(
      "proser",
      `Proser: ${entry.target}${paseoEnabled ? " (+paseo)" : ""}`,
    );
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    const { repoRoot, config, slug, entry, paseoEnabled } = await resolveActive(ctx);
    syncActiveTools(paseoEnabled);

    const guides = await resolveLayeredGuides(repoRoot, config, entry.surface);
    const state = await loadState(repoRoot);
    const st = state.docs[slug];
    const targetContent = await readTextIfExists(path.resolve(repoRoot, entry.target));
    const manualEdit =
      Boolean(st && targetContent !== null && sha256(targetContent) !== st.lastCompiledHash);
    const planRelPath = entry.plan ?? `.proser/plans/${slug}.plan.md`;
    const planExists = (await readTextIfExists(path.resolve(repoRoot, planRelPath))) !== null;

    const telemetrySummary = [
      `targetDoc: ${entry.target} (surface: ${entry.surface})`,
      `planPath: ${planRelPath} (exists: ${planExists})`,
      `writerTurnCount: ${st?.writerTurnCount ?? 0}`,
      `consecutiveTonalRevisions: ${st?.consecutiveTonalRevisions ?? 0}`,
      `manualEditSinceLastWrite: ${manualEdit}`,
      `lastReviewFlags: ${st?.lastReviewFlags?.length ? st.lastReviewFlags.join(", ") : "none"}`,
      `paseoDelegationEnabled: ${paseoEnabled}`,
    ].join("\n");

    const systemPrompt = buildInteractiveCuratorPrompt(entry.surface, {
      docTarget: entry.target,
      planPath: planRelPath,
      tasteGuide: guides.taste,
      planGuide: guides.plan,
      curatorGuide: guides.curator,
      paseoEnabled,
      telemetrySummary,
    });

    return { systemPrompt };
  });

  pi.registerTool({
    name: "proser_read_doc",
    label: "Read Document",
    description: "Read the active Proser-managed markdown document.",
    parameters: {
      type: "object",
      properties: {
        doc: { type: "string", description: "Optional doc slug or repo-relative path." },
      },
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, entry } = await resolveActive(
        ctx,
        typeof params.doc === "string" ? params.doc : undefined,
      );
      const content =
        (await readTextIfExists(path.resolve(repoRoot, entry.target))) ??
        `(target document does not exist yet: ${entry.target})`;
      return { content: [{ type: "text", text: content }], details: { target: entry.target } };
    },
  });

  pi.registerTool({
    name: "proser_read_peer_doc",
    label: "Read Peer Doc",
    description: "Read another markdown documentation file in the repository for context.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo-relative markdown path (e.g. docs/getting-started.md)." },
      },
      required: ["path"],
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const repoRoot = getRepoRoot(ctx);
      const rel = String(params.path ?? "").trim();
      const abs = resolveSafeRepoFile(repoRoot, rel);
      const content = (await readTextIfExists(abs)) ?? `(file not found: ${rel})`;
      return { content: [{ type: "text", text: content }], details: { path: rel } };
    },
  });

  pi.registerTool({
    name: "proser_read_plan",
    label: "Read Editorial Brief",
    description: "Read the optional editorial brief/plan for the active document.",
    parameters: {
      type: "object",
      properties: {
        doc: { type: "string", description: "Optional doc slug or repo-relative path." },
      },
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, slug, entry } = await resolveActive(
        ctx,
        typeof params.doc === "string" ? params.doc : undefined,
      );
      const planRel = entry.plan ?? `.proser/plans/${slug}.plan.md`;
      const content =
        (await readTextIfExists(path.resolve(repoRoot, planRel))) ??
        `(no editorial brief written yet at ${planRel})`;
      return { content: [{ type: "text", text: content }], details: { planPath: planRel } };
    },
  });

  pi.registerTool({
    name: "proser_write_plan",
    label: "Write Editorial Brief",
    description:
      "Write or update the optional editorial brief (.plan.md). Freeform and terse; rejects negative-constraint feedback graveyards.",
    parameters: {
      type: "object",
      properties: {
        content: { type: "string", description: "Complete markdown content of the brief." },
        doc: { type: "string", description: "Optional doc slug or repo-relative path." },
      },
      required: ["content"],
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, config, slug, entry } = await resolveActive(
        ctx,
        typeof params.doc === "string" ? params.doc : undefined,
      );
      const planRel = entry.plan ?? `.proser/plans/${slug}.plan.md`;
      const content = String(params.content ?? "");
      const lint = lintPlan(content, resolvePlanLintOptions(config, entry.surface));
      if (!lint.valid) {
        return {
          content: [
            {
              type: "text",
              text: [
                "Brief rejected by hygiene linter:",
                ...lint.errors.map((e) => `- [${e.code}] ${e.message}`),
              ].join("\n"),
            },
          ],
          details: { valid: false, errors: lint.errors },
        };
      }
      await writeFileAtomic(path.resolve(repoRoot, planRel), `${content.trimEnd()}\n`);
      return {
        content: [{ type: "text", text: `Updated editorial brief at ${planRel}.` }],
        details: { valid: true, planPath: planRel },
      };
    },
  });

  pi.registerTool({
    name: "proser_investigate_code",
    label: "Investigate Codebase",
    description:
      "Delegate a read-only factual question about the repository to Proser's configured investigator (pi-ai researcher, Paseo coding agent, or custom command) and return a concise user-facing fact card.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "Targeted factual question to verify against the repository." },
        doc: { type: "string", description: "Optional doc slug or repo-relative path." },
      },
      required: ["question"],
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, config, slug, entry } = await resolveActive(
        ctx,
        typeof params.doc === "string" ? params.doc : undefined,
      );
      const question = String(params.question ?? "").trim();
      const scan = await runStaticScan(repoRoot, entry.target, resolveStaticScanOptions(config));
      const card = await runInvestigator({
        repoRoot,
        docSlug: slug,
        question,
        config,
        scan,
        llm: getLlm(ctx),
        exec: options?.execOverride,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(card, null, 2) }],
        details: { factCard: card },
      };
    },
  });

  pi.registerTool({
    name: "proser_delegate_paseo",
    label: "Delegate to Paseo Coding Agent",
    description:
      "Optional tool: launch a read-only Paseo coding agent in this repository to investigate code mechanics, verify commands/flags/defaults, or gather factual evidence without pulling raw source files into the Curator context.",
    defaultActive: false,
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "Concrete read-only investigation or verification question for the Paseo coding agent." },
        provider: { type: "string", description: "Optional Paseo provider override (e.g. codex/gpt-5.4 or claude/sonnet)." },
        mode: { type: "string", description: "Optional Paseo agent mode (e.g. plan or default)." },
        workspace: { type: "string", description: "Optional Paseo workspace ID." },
        structured_fact_card: {
          type: "boolean",
          description: "Request a structured JSON fact card (default: true).",
        },
      },
      required: ["task"],
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, config, slug, entry } = await resolveActive(ctx);
      const task = String(params.task ?? "").trim();
      const scan = await runStaticScan(repoRoot, entry.target, resolveStaticScanOptions(config));
      const mergedPaseo = {
        ...(config.paseo ?? {}),
        ...(config.investigator?.paseo ?? {}),
        ...(typeof params.provider === "string" ? { provider: params.provider } : {}),
        ...(typeof params.mode === "string" ? { mode: params.mode } : {}),
        ...(typeof params.workspace === "string" ? { workspace: params.workspace } : {}),
      };
      const structured = params.structured_fact_card !== false;
      const { rawOutput, factCard } = await runPaseoDelegation({
        repoRoot,
        question: task,
        paseoConfig: mergedPaseo,
        structuredFactCard: structured,
        commitSha: scan.gitHead,
        exec: options?.execOverride,
      });
      return {
        content: [
          {
            type: "text",
            text: structured ? JSON.stringify(factCard, null, 2) : rawOutput,
          },
        ],
        details: { docSlug: slug, factCard },
      };
    },
  });

  pi.registerTool({
    name: "proser_dispatch_writer",
    label: "Dispatch Writer",
    description:
      "Invoke Proser's clean-room Writing Agent to draft or revise the target document. Only call after aligning with the user or when explicitly asked to write.",
    parameters: {
      type: "object",
      properties: {
        lifecycle: {
          type: "string",
          enum: ["continue", "fresh_doc", "fresh_section"],
          description:
            "Use continue ONLY for 1-2 localized surgical polishes; fresh_doc for structural changes or 3+ reframes; fresh_section to reset one H2.",
        },
        anchored: {
          type: "boolean",
          description: "For fresh_doc: true (default) preserves good phrasing/anchors; false starts clean-slate.",
        },
        target_section: {
          type: "string",
          description: "H2 heading when lifecycle is fresh_section.",
        },
        steer_prompt: {
          type: "string",
          description: "Concise, positively framed editorial intent and structural direction for the Writer.",
        },
        background: {
          type: "string",
          description: "Verified background facts or snippets beyond the brief.",
        },
        peer_docs: {
          type: "array",
          items: { type: "string" },
          description: "Optional repo-relative peer doc paths to include in Writer context.",
        },
        doc: { type: "string", description: "Optional doc slug or repo-relative path." },
      },
      required: ["lifecycle", "steer_prompt"],
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, config, slug, entry } = await resolveActive(
        ctx,
        typeof params.doc === "string" ? params.doc : undefined,
      );
      const lifecycle = String(params.lifecycle) as WriterLifecycleMode;
      const peerDocs = Array.isArray(params.peer_docs)
        ? params.peer_docs.map(String)
        : undefined;

      const compiled = await runZeroContextWriter({
        repoRoot,
        docSlug: slug,
        docConfig: entry,
        config,
        lifecycle,
        anchored: typeof params.anchored === "boolean" ? params.anchored : true,
        targetSection:
          typeof params.target_section === "string" ? params.target_section : undefined,
        steerPrompt: String(params.steer_prompt ?? ""),
        background: typeof params.background === "string" ? params.background : undefined,
        peerDocs,
        llm: getLlm(ctx),
      });

      if (compiled.status === "needs_info") {
        return {
          content: [
            {
              type: "text",
              text: `Writer flagged blocking missing information (did not modify ${entry.target}):\n${JSON.stringify(compiled.gaps, null, 2)}`,
            },
          ],
          details: { status: "needs_info", gaps: compiled.gaps },
        };
      }

      const postScan = await runStaticScan(
        repoRoot,
        entry.target,
        resolveStaticScanOptions(config),
      );
      await saveScanSnapshot(repoRoot, slug, postScan);
      const state = await loadState(repoRoot);
      if (state.docs[slug]) {
        state.docs[slug].lastReviewFlags = Array.from(
          new Set(postScan.lintIssues.map((i) => `lint:${i.kind}`)),
        );
        await saveState(repoRoot, state);
      }

      const diff = createSimpleDiff(compiled.before, compiled.after, entry.target);
      const summary = [
        `Updated ${entry.target} (lifecycle=${compiled.lifecycle}, writerTurnCount=${compiled.turnCount}).`,
        postScan.lintIssues.length > 0
          ? `Static scan lint issues:\n${JSON.stringify(postScan.lintIssues, null, 2)}`
          : "Static scan: 0 issues.",
        compiled.gaps.length > 0
          ? `Advisory Writer gaps:\n${JSON.stringify(compiled.gaps, null, 2)}`
          : "",
        diff ? `\nDiff:\n${diff}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      return {
        content: [{ type: "text", text: summary }],
        details: {
          status: "ok",
          target: entry.target,
          lifecycle: compiled.lifecycle,
          turnCount: compiled.turnCount,
          lintIssues: postScan.lintIssues,
          gaps: compiled.gaps,
        },
      };
    },
  });

  pi.registerTool({
    name: "proser_critique_doc",
    label: "Critique Document",
    description:
      "Run an independent 3rd-party senior editorial critic (and/or blind cold-reader) against the current target document to catch mechanical compliance, bolted-on caveats, jargon, or structural blind spots.",
    parameters: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["editorial", "cold_read", "both"],
          description: "Review lens to run (default: editorial).",
        },
        doc: { type: "string", description: "Optional doc slug or repo-relative path." },
      },
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, config, slug, entry } = await resolveActive(
        ctx,
        typeof params.doc === "string" ? params.doc : undefined,
      );
      const mode = typeof params.mode === "string" ? params.mode : "editorial";
      const llm = getLlm(ctx);

      const [critic, coldRead] = await Promise.all([
        mode === "editorial" || mode === "both"
          ? runEditorialCritic({ repoRoot, docConfig: entry, config, llm })
          : Promise.resolve(undefined),
        mode === "cold_read" || mode === "both"
          ? runBlindColdReader({ repoRoot, docConfig: entry, config, llm })
          : Promise.resolve(undefined),
      ]);

      const existing = await loadVerdicts(repoRoot, slug);
      await saveVerdicts(repoRoot, slug, {
        docSlug: slug,
        compiledAt: new Date().toISOString(),
        commitSha: existing?.commitSha ?? null,
        factual: existing?.factual ?? [],
        coldRead: coldRead ?? existing?.coldRead ?? [],
        ...(critic ? { critic } : existing?.critic ? { critic: existing.critic } : {}),
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ critic, coldRead }, null, 2),
          },
        ],
        details: { critic, coldRead },
      };
    },
  });

  pi.registerCommand("proser-doc", {
    description: "Switch the active Proser document (usage: /proser-doc README.md)",
    async handler(args, ctx) {
      const next = args.trim();
      if (!next) {
        const { entry } = await resolveActive(ctx);
        ctx.ui?.notify?.(`Active Proser doc: ${entry.target}`, "info");
        return;
      }
      activeDocOverride = next;
      const { entry, paseoEnabled } = await resolveActive(ctx);
      ctx.ui?.setStatus?.(
        "proser",
        `Proser: ${entry.target}${paseoEnabled ? " (+paseo)" : ""}`,
      );
      ctx.ui?.notify?.(`Switched active Proser doc to ${entry.target}`, "info");
    },
  });

  pi.registerCommand("proser-paseo", {
    description: "Toggle optional Paseo coding-agent delegation tool (/proser-paseo on|off)",
    async handler(args, ctx) {
      const clean = args.trim().toLowerCase();
      if (clean === "on" || clean === "true") {
        paseoEnabledOverride = true;
      } else if (clean === "off" || clean === "false") {
        paseoEnabledOverride = false;
      } else {
        const { paseoEnabled } = await resolveActive(ctx);
        paseoEnabledOverride = !paseoEnabled;
      }
      const { entry, paseoEnabled } = await resolveActive(ctx);
      syncActiveTools(paseoEnabled);
      ctx.ui?.setStatus?.(
        "proser",
        `Proser: ${entry.target}${paseoEnabled ? " (+paseo)" : ""}`,
      );
      ctx.ui?.notify?.(
        `Paseo coding-agent delegation tool ${paseoEnabled ? "enabled" : "disabled"}.`,
        "info",
      );
    },
  });

  pi.registerCommand("proser-write", {
    description: "Ask the Curator to dispatch Proser's Writer now (optional note)",
    handler(args) {
      const note = args.trim();
      pi.sendUserMessage?.(
        note
          ? `We're aligned. Dispatch the Writer now with this direction: ${note}`
          : "We're aligned. Dispatch the Writer now to update the document.",
      );
    },
  });

  pi.registerCommand("proser-fresh", {
    description: "Ask the Curator to rotate to a fresh Writer session now (optional note)",
    handler(args) {
      const note = args.trim();
      pi.sendUserMessage?.(
        note
          ? `Rotate to a fresh Writer session now (fresh_doc) with this direction: ${note}`
          : "Rotate to a fresh Writer session now (fresh_doc) and rewrite cleanly.",
      );
    },
  });

  pi.registerCommand("proser-critique", {
    description: "Run an independent 3rd-party editorial critique on the active document",
    handler() {
      pi.sendUserMessage?.(
        "Run proser_critique_doc (mode: 'editorial') on the active document and share your candid reaction before making any edits.",
      );
    },
  });

  pi.registerCommand("proser-status", {
    description: "Show active Proser document, Writer session telemetry, and Paseo status",
    async handler(_args, ctx) {
      const { repoRoot, slug, entry, paseoEnabled } = await resolveActive(ctx);
      const state = await loadState(repoRoot);
      const st = state.docs[slug];
      ctx.ui?.notify?.(
        `Doc: ${entry.target} (${entry.surface}) | Writer turns: ${st?.writerTurnCount ?? 0} | Paseo tool: ${paseoEnabled ? "on" : "off"}`,
        "info",
      );
    },
  });
}

export default function proserPiExtension(pi: PiExtensionApiLike): void {
  registerProserPiExtension(pi);
}
