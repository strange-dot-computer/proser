import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  clampThinkingLevel,
  getCurrentSystemMessage,
  type AssistantMessage,
  type Context,
  type Message,
  type ThinkingLevel,
  type Tool,
} from "@earendil-works/pi-ai";
import { PiAiClient } from "../llm/pi-ai-client.js";
import { isLeadSection, extractSectionContext } from "../markdown/sections.js";
import { lintPlan } from "../plan/linter.js";
import { runBlindColdReader } from "../roles/cold-reader.js";
import {
  classifyDraftSlop,
  renderShadowRubricForReviewer,
  runEditorialCritic,
  runPairwiseReviewer,
} from "../roles/critic.js";
import {
  assembleForkDraft,
  DRAFT_STRATEGIES,
  draftsCollapsed,
  routeDraftStrategy,
  runForkDrafter,
  type DraftClassifier,
} from "../roles/fork-drafter.js";
import {
  runInvestigator,
  runPaseoDelegation,
  type CommandExecutor,
  type PaseoDelegationAccess,
} from "../roles/investigator.js";
import { buildInteractiveCuratorPrompt } from "../roles/prompts.js";
import {
  createToolCallIntentGuard,
  type PiClassifierModelLike,
  type PiClassifierResultLike,
  type ToolCallEventLike,
} from "./intent-guard.js";
import {
  buildRecalibrationHandoff,
  parseRecalibrateArgs,
  shouldSuggestRecalibration,
  type RecalibrationMode,
} from "../roles/recalibrator.js";
import {
  filterShadowRubricForReviewer,
  observeManualIdeDiff,
  observeUserCritique,
} from "../roles/taste-observer.js";
import { isShadowRubricPath, publishWriterDraft, runZeroContextWriter, type WriterRunResult } from "../roles/writer.js";
import { analyzeProse, listMarkdownFiles, runStaticScan } from "../scanner/static-scanner.js";
import type {
  DocConfig,
  DocSurface,
  DraftDispatchStrategy,
  LlmClient,
  LlmMessage,
  LlmRequest,
  LlmResponse,
  LlmToolCall,
  ProserConfig,
  ProserState,
  ReasoningEffort,
  RoleName,
  WriterLifecycleMode,
} from "../types.js";
import {
  inferSurface,
  loadConfig,
  resolveDocEntry,
  resolveCrossFamilyRoleConfig,
  resolveLayeredGuides,
  resolvePlanLintOptions,
  resolveStaticScanOptions,
  slugifyDoc,
} from "../workspace/config.js";
import { fileExists, readTextIfExists, sha256, withDocLock, writeFileAtomic } from "../workspace/fs.js";
import {
  captureManualIdeDiff,
  dismissShadowEntry,
  listShadowRubricEntries,
  loadShadowRubric,
  markShadowEntryPromoted,
  saveShadowRubric,
} from "../workspace/shadow-rubric.js";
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
  getAvailable?: () => PiModelLike[];
  findOfType?: (
    type: "classifier",
    provider: string,
    modelId: string,
  ) => PiClassifierModelLike | undefined;
  getAvailableOfType?: (
    type: "classifier",
    provider?: string,
  ) => Promise<readonly PiClassifierModelLike[]>;
  classify?: (
    model: PiClassifierModelLike,
    context: {
      state: Record<string, unknown>;
      questions: Record<
        string,
        {
          type: "choice";
          instructions: string;
          criteria: Record<string, string>;
        }
      >;
    },
    options?: { signal?: AbortSignal },
  ) => Promise<PiClassifierResultLike>;
  streamSimple(
    model: PiModelLike,
    context: Context,
    options?: Record<string, unknown>,
  ): { result(): Promise<AssistantMessage> };
}

interface PiSessionEntryLike {
  type: string;
  customType?: string;
  data?: unknown;
  message?: unknown;
}

interface WorkspaceSessionState {
  repoRoot: string;
  focusedDoc: string | null;
  paseoEnabled: boolean | null;
}

const WORKSPACE_SESSION_ENTRY = "proser:workspace";

function readWorkspaceSession(entries: readonly PiSessionEntryLike[]): Partial<WorkspaceSessionState> {
  let fallback: Partial<WorkspaceSessionState> | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "custom" && entry.customType === WORKSPACE_SESSION_ENTRY) {
      const data = entry.data as Partial<WorkspaceSessionState> | undefined;
      if (typeof data?.repoRoot === "string" && path.isAbsolute(data.repoRoot)) {
        return data;
      }
    }
    if (!fallback && entry.type === "message") {
      const message = entry.message as {
        role?: string;
        toolName?: string;
        details?: { ok?: boolean; workspaceRoot?: string };
      } | undefined;
      const details = message?.details;
      if (message?.role === "toolResult" && message.toolName === "proser_set_workspace" &&
          details?.ok && typeof details.workspaceRoot === "string" && path.isAbsolute(details.workspaceRoot)) {
        fallback = { repoRoot: details.workspaceRoot, focusedDoc: null };
      }
    }
  }
  return fallback ?? {};
}

export interface PiSessionBeforeCompactEventLike {
  preparation?: {
    messagesToSummarize?: readonly unknown[];
    turnPrefixMessages?: readonly unknown[];
    previousSummary?: string;
    tokensBefore?: number;
    firstKeptEntryId?: string;
  };
  branchEntries?: readonly PiSessionEntryLike[];
  customInstructions?: string;
  reason?: "manual" | "threshold" | "overflow";
  willRetry?: boolean;
  signal?: AbortSignal;
}

export interface PiExtensionContextLike {
  cwd: string;
  sessionManager?: { getBranch(): readonly PiSessionEntryLike[]; getSessionId?(): string };
  getSystemPrompt?: () => string;
  thinkingLevel?: ThinkingLevel;
  signal?: AbortSignal;
  model?: PiModelLike;
  modelRegistry?: PiModelRegistryLike;
  getContextUsage?: () =>
    | {
        tokens?: number | null;
        contextWindow?: number;
        percent?: number | null;
      }
    | undefined;
  compact?: (options?: {
    customInstructions?: string;
    onComplete?: (result?: unknown) => void;
    onError?: (error: Error) => void;
  }) => void;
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
  appendEntry?: (customType: string, data: WorkspaceSessionState) => void;
}

export interface ProserPiExtensionOptions {
  defaultRepoRoot?: string;
  defaultDoc?: string;
  enablePaseo?: boolean;
  llmOverride?: LlmClient;
  execOverride?: CommandExecutor;
}

const execFileAsync = promisify(execFile);

const defaultGitExec: CommandExecutor = async (command, args, options) => {
  const res = await execFileAsync(command, args, {
    cwd: options.cwd,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
};

const NATIVE_DISCOVERY_TOOLS = new Set(["read", "grep", "find", "ls", "bash"]);

const CORE_PROSER_TOOLS = [
  "proser_list_docs",
  "proser_read_doc",
  "proser_git_diff",
  "proser_set_workspace",
  "proser_read_plan",
  "proser_write_plan",
  "proser_update_guide",
  "proser_investigate_code",
  "proser_dispatch_writer",
  "proser_draft_variants",
  "proser_critique_doc",
];

const PROSER_GUIDANCE_ROOT_FILES = new Set([
  "taste.md",
  "curator.md",
  "writer.md",
  "review.md",
  "plans.md",
]);

const EDITORIAL_GUIDE_PATH = /^(?:(?:TASTE|WRITER|REVIEW|CURATOR|PLANS)\.md|surfaces\/[a-zA-Z0-9][a-zA-Z0-9_.-]*\.md)(?![\s\S])/;
const SAFE_EXEMPLAR_SURFACE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export interface WorkspaceDocSummary {
  path: string;
  slug: string;
  surface: DocSurface;
  exists: boolean;
  registered: boolean;
  planPath: string;
  planExists: boolean;
  writerTurnCount: number;
  consecutiveTonalRevisions: number;
  manualEditSinceLastWrite: boolean;
  lastReviewFlags: string[];
}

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

async function discoverWorkspaceDocs(
  repoRoot: string,
  config: ProserConfig,
  state: ProserState,
  directoryFilter?: string,
): Promise<WorkspaceDocSummary[]> {
  const startDir = directoryFilter
    ? resolveSafeRepoFile(repoRoot, directoryFilter)
    : repoRoot;
  const discoveredPaths = await listMarkdownFiles(repoRoot, {
    startDir,
    include: config.scan?.include,
    exclude: config.scan?.exclude,
    limit: 200,
    skipDotDirs: true,
  });

  const byPath = new Map<string, { slug: string; entry: DocConfig; registered: boolean }>();

  const normalizedFilter = directoryFilter
    ? directoryFilter.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
    : undefined;

  for (const [slug, entry] of Object.entries(config.docs)) {
    const normTarget = entry.target.replace(/\\/g, "/").replace(/^\.\//, "");
    if (
      normalizedFilter &&
      normTarget !== normalizedFilter &&
      !normTarget.startsWith(`${normalizedFilter}/`)
    ) {
      continue;
    }
    byPath.set(normTarget, { slug, entry: { ...entry, target: normTarget }, registered: true });
  }

  for (const rel of discoveredPaths) {
    const isRootGuidance = !rel.includes("/") && PROSER_GUIDANCE_ROOT_FILES.has(rel.toLowerCase());
    if (isRootGuidance && !byPath.has(rel)) {
      continue;
    }
    if (!byPath.has(rel)) {
      const slug = slugifyDoc(rel);
      byPath.set(rel, {
        slug,
        entry: {
          target: rel,
          surface: inferSurface(rel),
          plan: `.proser/plans/${slug}.plan.md`,
        },
        registered: false,
      });
    }
  }

  const sortedPaths = Array.from(byPath.keys()).sort((a, b) => {
    const aIsRootReadme = a.toLowerCase() === "readme.md";
    const bIsRootReadme = b.toLowerCase() === "readme.md";
    if (aIsRootReadme !== bIsRootReadme) return aIsRootReadme ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const results: WorkspaceDocSummary[] = [];

  for (const docPath of sortedPaths) {
    const item = byPath.get(docPath)!;
    const absDoc = resolveSafeRepoFile(repoRoot, item.entry.target);
    const planPath = item.entry.plan ?? `.proser/plans/${item.slug}.plan.md`;
    const absPlan = resolveSafeRepoFile(repoRoot, planPath);
    const st = state.docs[item.slug];
    const [docContent, planExists] = await Promise.all([
      readTextIfExists(absDoc),
      fileExists(absPlan),
    ]);
    const manualEditSinceLastWrite = Boolean(
      st && docContent !== null && sha256(docContent) !== st.lastCompiledHash,
    );

    results.push({
      path: item.entry.target,
      slug: item.slug,
      surface: item.entry.surface,
      exists: docContent !== null,
      registered: item.registered,
      planPath,
      planExists,
      writerTurnCount: st?.writerTurnCount ?? 0,
      consecutiveTonalRevisions: st?.consecutiveTonalRevisions ?? 0,
      manualEditSinceLastWrite,
      lastReviewFlags: st?.lastReviewFlags ?? [],
    });
  }

  return results;
}

function getAvailablePiModelIds(ctx: PiExtensionContextLike): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (provider: string, id: string) => {
    const key = `${provider}/${id}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  };
  if (ctx.model) {
    push(ctx.model.provider, ctx.model.id);
  }
  const available = ctx.modelRegistry?.getAvailable?.() ?? [];
  for (const m of available) {
    push(m.provider, m.id);
  }
  return out;
}

const VALID_REASONING_EFFORTS = new Set<ReasoningEffort>([
  "none",
  "low",
  "medium",
  "high",
]);

function applyPerCallRoleOverride(
  config: ProserConfig,
  roles: RoleName[],
  params: Record<string, unknown>,
  ctx: PiExtensionContextLike,
): ProserConfig {
  let provider =
    typeof params.provider === "string" && params.provider.trim()
      ? params.provider.trim()
      : undefined;
  let model =
    typeof params.model === "string" && params.model.trim() ? params.model.trim() : undefined;
  const rawReasoning =
    typeof params.reasoning === "string" && params.reasoning.trim()
      ? (params.reasoning.trim() as ReasoningEffort)
      : undefined;
  const reasoning =
    rawReasoning && VALID_REASONING_EFFORTS.has(rawReasoning) ? rawReasoning : undefined;

  if (!provider && model && model.includes("/")) {
    const slashIdx = model.indexOf("/");
    const candProvider = model.slice(0, slashIdx);
    const candModel = model.slice(slashIdx + 1);
    const available = getAvailablePiModelIds(ctx);
    if (
      ctx.modelRegistry?.find(candProvider, candModel) ||
      available.includes(`${candProvider}/${candModel}`)
    ) {
      provider = candProvider;
      model = candModel;
    }
  }

  if (!provider && !model && !reasoning) {
    return config;
  }

  const nextRoles = { ...config.roles };
  for (const role of roles) {
    nextRoles[role] = {
      ...nextRoles[role],
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(reasoning ? { reasoning } : {}),
    };
  }
  return { ...config, roles: nextRoles };
}

function createDraftClassifier(ctx: PiExtensionContextLike, signal?: AbortSignal): DraftClassifier | undefined {
  const registry = ctx.modelRegistry;
  if (!registry?.classify || !registry.getAvailableOfType) return undefined;
  const model = registry.getAvailableOfType("classifier").then((models) =>
    models.find((candidate) => candidate.id === "jev-1.14") ?? models[0],
  ).catch(() => undefined);
  return async (state, questions) => {
    try {
      const selected = await model;
      if (!selected) return undefined;
      const result = await registry.classify!(selected, { state, questions }, { signal });
      if (result.stopReason !== "stop") return undefined;
      return Object.fromEntries(Object.entries(result.answers).filter(
        ([, answer]) => answer.type === "choice",
      )) as Awaited<ReturnType<DraftClassifier>>;
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  };
}

function latestUserText(messages: Message[]): string {
  const message = messages.findLast((item) => item.role === "user");
  return typeof message?.content === "string" ? message.content
    : message?.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n") ?? "";
}

function withCrossFamilyRole(
  config: ProserConfig,
  role: "writer" | "critic",
  ctx: PiExtensionContextLike,
  avoid: string | string[] | undefined,
  surface: DocSurface,
): ProserConfig {
  const models = ctx.modelRegistry?.getAvailable?.() ?? [];
  return {
    ...config,
    roles: {
      ...config.roles,
      [role]: resolveCrossFamilyRoleConfig(config, role, avoid,
        ctx.model ? [ctx.model, ...models] : models, surface),
    },
  };
}

export function registerProserPiExtension(
  pi: PiExtensionApiLike,
  options?: ProserPiExtensionOptions,
): void {
  const fallbackClient = new PiAiClient();
  const defaultRepoRoot =
    options?.defaultRepoRoot?.trim() || process.env.PROSER_REPO_ROOT?.trim() || undefined;
  const defaultDoc =
    options?.defaultDoc?.trim() || process.env.PROSER_DOC?.trim() || undefined;
  const defaultPaseoEnabled =
    options?.enablePaseo ??
    (process.env.PROSER_ENABLE_PASEO === "1" || process.env.PROSER_ENABLE_PASEO === "true"
      ? true
      : undefined);

  let repoRootOverride = defaultRepoRoot;
  let focusedDoc = defaultDoc;
  let paseoEnabledOverride = defaultPaseoEnabled;
  let pendingRecalibration: { mode: RecalibrationMode; userNote?: string } | null = null;
  let lastRecalibrationSuggestion: string | null = null;

  const getRepoRoot = (ctx: PiExtensionContextLike): string =>
    path.resolve(repoRootOverride ?? ctx.cwd);

  const loadShadowRubricText = async (repoRoot: string): Promise<string | null> => {
    const md = await readTextIfExists(path.join(repoRoot, ".proser", "shadow-rubric.md"));
    if (md && md.trim()) return md;
    const json = await readTextIfExists(path.join(repoRoot, ".proser", "shadow-rubric.json"));
    if (json && json.trim()) return json;
    return null;
  };

  const runEditorialRecalibration = async (
    ctx: PiExtensionContextLike,
    params: {
      transcript: readonly unknown[];
      mode: RecalibrationMode;
      userNote?: string;
      previousSummary?: string;
    },
  ) => {
    const { repoRoot, config } = await resolveWorkspace(ctx);
    const focusedResolved = focusedDoc ? resolveDocEntry(config, focusedDoc) : undefined;
    const planRel = focusedResolved
      ? focusedResolved.entry.plan ?? `.proser/plans/${focusedResolved.slug}.plan.md`
      : undefined;

    const [docContent, planContent, shadowRubric] = await Promise.all([
      focusedResolved
        ? readTextIfExists(resolveSafeRepoFile(repoRoot, focusedResolved.entry.target))
        : Promise.resolve(null),
      planRel
        ? readTextIfExists(resolveSafeRepoFile(repoRoot, planRel))
        : Promise.resolve(null),
      loadShadowRubricText(repoRoot),
    ]);

    return buildRecalibrationHandoff({
      transcript: params.transcript,
      targetDoc: focusedResolved
        ? {
            path: focusedResolved.entry.target,
            absolutePath: path.resolve(repoRoot, focusedResolved.entry.target),
            slug: focusedResolved.slug,
            surface: focusedResolved.entry.surface,
            content: docContent,
          }
        : undefined,
      plan: planRel
        ? {
            path: planRel,
            content: planContent,
          }
        : undefined,
      shadowRubric,
      mode: params.mode,
      userNote: params.userNote,
      previousSummary: params.previousSummary,
      llm: getLlm(ctx),
      config,
      repoRoot,
      docSlug: focusedResolved?.slug ?? "workspace",
    });
  };

  const persistWorkspace = (ctx: PiExtensionContextLike) => {
    pi.appendEntry?.(WORKSPACE_SESSION_ENTRY, {
      repoRoot: getRepoRoot(ctx),
      focusedDoc: focusedDoc ?? null,
      paseoEnabled: paseoEnabledOverride ?? null,
    });
  };

  const describeWorkspace = async (repoRoot: string): Promise<string> => {
    const exec = options?.execOverride ?? defaultGitExec;
    const branch = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoRoot })
      .then(({ stdout }) => stdout.trim() || "unknown", () => "unknown");
    return `[workspace: ${repoRoot} @ ${branch}]`;
  };

  const resolveWorkspace = async (ctx: PiExtensionContextLike) => {
    const repoRoot = getRepoRoot(ctx);
    const rawConfig = await loadConfig(repoRoot);
    const config = applyActivePiModelDefaults(rawConfig, ctx);
    const paseoEnabled =
      paseoEnabledOverride ??
      Boolean(config.paseo?.enabled || config.investigator?.type === "paseo");
    return { repoRoot, config, paseoEnabled };
  };

  const resolveTargetDoc = async (
    ctx: PiExtensionContextLike,
    explicitDoc?: string,
  ): Promise<
    | {
        ok: true;
        repoRoot: string;
        config: ProserConfig;
        slug: string;
        entry: DocConfig;
        paseoEnabled: boolean;
      }
    | {
        ok: false;
        message: string;
        availableDocs: string[];
      }
  > => {
    const { repoRoot, config, paseoEnabled } = await resolveWorkspace(ctx);
    const docArg = explicitDoc?.trim() || focusedDoc;
    if (!docArg) {
      const state = await loadState(repoRoot);
      const docs = await discoverWorkspaceDocs(repoRoot, config, state);
      const availableDocs = docs.map((d) => d.path);
      const listing =
        availableDocs.length > 0
          ? `Available docs: ${availableDocs.slice(0, 12).join(", ")}${availableDocs.length > 12 ? ", ..." : ""}.`
          : "No markdown docs found yet; pass a new repo-relative path such as README.md.";
      return {
        ok: false,
        availableDocs,
        message: `Specify \`doc\` (repo-relative path or slug) or pin a focus doc with \`/proser-doc <path>\`. ${listing}`,
      };
    }
    const { slug, entry } = resolveDocEntry(config, docArg);
    resolveSafeRepoFile(repoRoot, entry.target);
    return { ok: true, repoRoot, config, slug, entry, paseoEnabled };
  };

  const formatStatusBar = (paseoEnabled: boolean, resolvedFocus?: string) => {
    const base = resolvedFocus ? `Proser: ${resolvedFocus}` : "Proser (multi-doc)";
    return paseoEnabled ? `${base} (+paseo)` : base;
  };

  const intentGuard = createToolCallIntentGuard();
  const discoveredNativeTools = new Set<string>();
  const observedDiffHashes = new Map<string, string>();
  const pendingObservations = new Set<Promise<void>>();

  const trackBackgroundObservation = (task: Promise<unknown>, label: string): void => {
    const wrapped = task
      .then(() => undefined)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes("MissingModelConfigError") && !message.includes("Missing provider")) {
          console.error(`[proser] background ${label} failed: ${message}`);
        }
      })
      .finally(() => {
        pendingObservations.delete(wrapped);
      });
    pendingObservations.add(wrapped);
  };

  const validateAndWriteProserGuide = async (params: {
    repoRoot: string;
    config: ProserConfig;
    relativeFile: string;
    content: string;
  }): Promise<{ ok: true; absolutePath: string; warnings: string[] } | { ok: false; error: string }> => {
    const guideRoot = path.join(params.repoRoot, ".proser");
    const absolutePath = path.join(guideRoot, params.relativeFile);
    if (
      Object.values(params.config.docs).some(
        (doc) => path.resolve(params.repoRoot, doc.target) === absolutePath,
      )
    ) {
      return { ok: false, error: "The requested guide path is registered as a target document." };
    }

    const lint = lintPlan(
      params.content.replace(/^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/gm, "## $1"),
      {
        forbidEmDash: resolveStaticScanOptions(params.config).forbidEmDash,
      },
    );
    if (!lint.valid) {
      return { ok: false, error: lint.errors.map((issue) => issue.message).join("\n") };
    }

    const parent = path.dirname(absolutePath);
    const directories = parent === guideRoot ? [guideRoot] : [guideRoot, parent];
    for (const directory of directories) {
      const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (info && !info.isDirectory()) {
        return { ok: false, error: `Guide directory must be a real directory: ${directory}` };
      }
    }

    const warnings: string[] = [];
    if (params.relativeFile.startsWith("surfaces/")) {
      if (params.content.trimEnd().split("\n").length > 40) {
        warnings.push("This surface guide exceeds 40 lines. Keep guidance short enough to reuse across documents.");
      }
      const stepHeadings = params.content.match(/^ {0,3}#{1,6}\s+(?:step\s+)?\d+[.):]?\s+/gim);
      if ((stepHeadings?.length ?? 0) >= 3) {
        warnings.push("This surface guide prescribes a sequence of sections. Prefer guidance that fits more than one document.");
      }
    }

    await writeFileAtomic(absolutePath, `${params.content.trimEnd()}\n`);
    return { ok: true, absolutePath, warnings };
  };

  const syncActiveTools = (paseoEnabled: boolean) => {
    for (const name of pi.getActiveTools()) {
      if (NATIVE_DISCOVERY_TOOLS.has(name)) {
        discoveredNativeTools.add(name);
      }
    }
    const tools = [
      ...discoveredNativeTools,
      ...CORE_PROSER_TOOLS,
      ...(paseoEnabled ? ["proser_delegate_paseo"] : []),
    ];
    pi.setActiveTools(tools);
  };

  const getLlm = (ctx: PiExtensionContextLike): LlmClient =>
    options?.llmOverride ?? createPiAwareLlmClient(ctx, fallbackClient);

  pi.on("tool_call", async (event: ToolCallEventLike, ctx) => {
    const { repoRoot, config } = await resolveWorkspace(ctx);
    return intentGuard.evaluate(event, config, ctx, { repoRoot, focusedDoc });
  });

  pi.on("session_start", async (_event, ctx) => {
    const saved = readWorkspaceSession(ctx.sessionManager?.getBranch() ?? []);
    repoRootOverride = saved.repoRoot ?? defaultRepoRoot;
    focusedDoc = saved.focusedDoc === null ? undefined : saved.focusedDoc ?? defaultDoc;
    paseoEnabledOverride = saved.paseoEnabled === null ? undefined : saved.paseoEnabled ?? defaultPaseoEnabled;
    pendingRecalibration = null;
    lastRecalibrationSuggestion = null;
    const { config, paseoEnabled } = await resolveWorkspace(ctx);
    syncActiveTools(paseoEnabled);
    const resolvedFocus = focusedDoc ? resolveDocEntry(config, focusedDoc).entry.target : undefined;
    ctx.ui?.setStatus?.("proser", formatStatusBar(paseoEnabled, resolvedFocus));
  });

  pi.on("session_before_compact", async (event: PiSessionBeforeCompactEventLike, ctx) => {
    const pending = pendingRecalibration;
    pendingRecalibration = null;

    const mode: RecalibrationMode = pending?.mode ?? "diagnostic";
    const userNote = pending?.userNote ?? event.customInstructions?.trim() ?? undefined;
    const preparedMessages = [
      ...(event.preparation?.turnPrefixMessages ?? []),
      ...(event.preparation?.messagesToSummarize ?? []),
    ];
    const transcript =
      preparedMessages.length > 0
        ? preparedMessages
        : (event.branchEntries ?? ctx.sessionManager?.getBranch() ?? []);

    try {
      const result = await runEditorialRecalibration(ctx, {
        transcript,
        mode,
        userNote,
        previousSummary: event.preparation?.previousSummary,
      });
      const savedLabel = result.relativeHandoffPath ?? result.handoffPath ?? "handoff";
      ctx.ui?.notify?.(
        `Editorial recalibration (${result.mode}, ~${result.estimatedTokens} tokens) saved to ${savedLabel}`,
        "info",
      );
      return {
        compaction: {
          summary: result.handoff,
          firstKeptEntryId: event.preparation?.firstKeptEntryId ?? "",
          tokensBefore: event.preparation?.tokensBefore ?? 0,
          details: {
            source: "proser-recalibrator",
            mode: result.mode,
            handoffPath: result.handoffPath,
            relativeHandoffPath: result.relativeHandoffPath,
            estimatedTokens: result.estimatedTokens,
          },
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.ui?.notify?.(
        `Proser editorial recalibration failed (${message}); falling back to default compaction.`,
        "warning",
      );
      return undefined;
    }
  });

  let curatorPrefix: { context: Context; model: PiModelLike; sessionId?: string } | undefined;
  let latestUserTurn = "";
  pi.on("context_with_system", (event: { messages: Array<{ role: string }> }, ctx) => {
    const messages = event.messages as Message[];
    latestUserTurn = latestUserText(messages);
    curatorPrefix = undefined;
    const systemPrompt = ctx.getSystemPrompt?.();
    if (!ctx.model || !systemPrompt || messages.some(
      (message) => !["system", "user", "assistant", "toolResult"].includes(message.role),
    )) return;

    // Pi projects the forced Curator prompt after the context event, retaining the tool declarations.
    const system = getCurrentSystemMessage(messages);
    const head: Message = { role: "system", content: systemPrompt, timestamp: system?.timestamp ?? 0,
      ...(system?.toolsAdded ? { toolsAdded: system.toolsAdded } : {}) };
    curatorPrefix = {
      context: { messages: structuredClone([head, ...messages.filter((message) => message.role !== "system")]) },
      model: ctx.model,
      sessionId: ctx.sessionManager?.getSessionId?.(),
    };
  });

  function getFork(ctx: PiExtensionContextLike, signal?: AbortSignal) {
    const prefix = curatorPrefix;
    const registry = ctx.modelRegistry;
    if (!prefix || !registry || prefix.sessionId !== ctx.sessionManager?.getSessionId?.()) return undefined;
    return {
      prefix: prefix.context,
      complete: (context: Context) => registry.streamSimple(prefix.model, context, {
        sessionId: prefix.sessionId,
        ...(ctx.thinkingLevel ? { reasoning: ctx.thinkingLevel } : {}),
        toolChoice: "none",
        signal,
      }).result(),
      provider: prefix.model.provider,
    };
  }

  pi.on("before_agent_start", async (event, ctx) => {
    curatorPrefix = undefined;
    latestUserTurn = "";
    const { repoRoot, config, paseoEnabled } = await resolveWorkspace(ctx);
    syncActiveTools(paseoEnabled);

    const focusedResolved = focusedDoc ? resolveDocEntry(config, focusedDoc) : undefined;
    const guides = await resolveLayeredGuides(
      repoRoot,
      config,
      focusedResolved?.entry.surface ?? "guide",
    );
    const state = await loadState(repoRoot);
    const docs = await discoverWorkspaceDocs(repoRoot, config, state);

    const userPrompt =
      typeof event?.prompt === "string" && event.prompt.trim()
        ? event.prompt.trim()
        : undefined;
    if (userPrompt) {
      const observedDoc = focusedResolved?.entry ?? docs.find((d) => d.writerTurnCount > 0);
      const observedTarget = focusedResolved?.entry.target ?? (observedDoc && "path" in observedDoc ? observedDoc.path : undefined);
      const observedSurface = focusedResolved?.entry.surface ?? observedDoc?.surface ?? "guide";
      trackBackgroundObservation(
        (async () => {
          const priorDraftExcerpt = observedTarget
            ? (await readTextIfExists(path.resolve(repoRoot, observedTarget)))?.slice(0, 2_400)
            : undefined;
          await observeUserCritique({
            repoRoot,
            userMessage: userPrompt,
            priorDraftExcerpt,
            surface: observedSurface,
            docPath: observedTarget,
            config,
            llm: getLlm(ctx),
            ctx,
          });
        })(),
        "taste observation (user critique)",
      );
    }

    const editedDoc =
      (focusedResolved
        ? docs.find((d) => d.slug === focusedResolved.slug && d.manualEditSinceLastWrite)
        : undefined) ?? docs.find((d) => d.manualEditSinceLastWrite);
    if (editedDoc) {
      trackBackgroundObservation(
        (async () => {
          const diff = await captureManualIdeDiff(repoRoot, editedDoc.slug, editedDoc.path);
          if (!diff) return;
          const diffKey = `${repoRoot}:${editedDoc.slug}`;
          const diffHash = sha256(diff);
          if (observedDiffHashes.get(diffKey) === diffHash) return;
          observedDiffHashes.set(diffKey, diffHash);
          await observeManualIdeDiff({
            repoRoot,
            unifiedDiff: diff,
            surface: editedDoc.surface,
            docPath: editedDoc.path,
            config,
            llm: getLlm(ctx),
            ctx,
          });
        })(),
        "taste observation (manual IDE diff)",
      );
    }

    const availableModels = getAvailablePiModelIds(ctx);
    const summaryLines: string[] = [
      `workspaceRoot: ${repoRoot}`,
      ...(repoRoot !== path.resolve(ctx.cwd) ? [
        `Native Pi tools run from ${ctx.cwd}. Pass absolute paths under ${repoRoot} to read and navigation tools, and run shell commands from that directory.`,
      ] : []),
      `mode: ${focusedResolved ? `focused (${focusedResolved.entry.target}, multi-doc enabled)` : "workspace-wide (multi-doc)"}`,
      `activeSessionModel: ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "configured via .proser/config.json"}`,
      ...(availableModels.length > 0
        ? [
            `availablePiModels: ${availableModels.slice(0, 20).join(", ")}${availableModels.length > 20 ? `, ... (+${availableModels.length - 20} more)` : ""}`,
          ]
        : []),
      `paseoDelegationEnabled: ${paseoEnabled}`,
    ];

    if (docs.length === 0) {
      summaryLines.push("workspaceDocs: none discovered yet");
    } else {
      summaryLines.push(`workspaceDocs (${docs.length} total):`);
      for (const d of docs.slice(0, 25)) {
        const flags = [
          `surface=${d.surface}`,
          d.planExists ? "brief=yes" : "brief=no",
          `writerTurns=${d.writerTurnCount}`,
          ...(d.manualEditSinceLastWrite ? ["manualEdit=yes"] : []),
          ...(d.lastReviewFlags.length > 0 ? [`flags=${d.lastReviewFlags.join(",")}`] : []),
        ].join(", ");
        summaryLines.push(`- ${d.path} (${flags})`);
      }
      if (docs.length > 25) {
        summaryLines.push(`- ... (${docs.length - 25} more; call proser_list_docs to inspect)`);
      }
    }

    const contextTokens = ctx.getContextUsage?.()?.tokens ?? undefined;
    const consecutiveTonalRevisions = focusedResolved
      ? (state.docs[focusedResolved.slug]?.consecutiveTonalRevisions ?? 0)
      : docs.reduce((max, d) => Math.max(max, d.consecutiveTonalRevisions), 0);
    const recalibrationSuggestion = shouldSuggestRecalibration({
      contextTokens,
      consecutiveTonalRevisions,
    });
    if (recalibrationSuggestion) {
      summaryLines.push(`recalibrationSuggestion: ${recalibrationSuggestion}`);
      if (recalibrationSuggestion !== lastRecalibrationSuggestion) {
        lastRecalibrationSuggestion = recalibrationSuggestion;
        ctx.ui?.notify?.(recalibrationSuggestion, "info");
      }
    } else {
      lastRecalibrationSuggestion = null;
    }

    const focusedPlanPath = focusedResolved
      ? focusedResolved.entry.plan ?? `.proser/plans/${focusedResolved.slug}.plan.md`
      : undefined;

    const systemPrompt = buildInteractiveCuratorPrompt({
      focusedDoc: focusedResolved?.entry.target,
      focusedSurface: focusedResolved?.entry.surface,
      focusedPlanPath,
      tasteGuide: guides.taste,
      planGuide: guides.plan,
      curatorGuide: guides.curator,
      paseoEnabled,
      workspaceSummary: summaryLines.join("\n"),
    });

    return { systemPrompt };
  });

  pi.registerTool({
    name: "proser_list_docs",
    label: "List Workspace Docs",
    description:
      "Discover markdown documentation files across the repository along with their inferred surfaces, optional editorial briefs, and Writer session telemetry.",
    parameters: {
      type: "object",
      properties: {
        format: {
          type: "string",
          enum: ["table", "json"],
          description: "Use JSON for full document records. Defaults to a compact table.",
        },
        directory: {
          type: "string",
          description: "Optional repo-relative subdirectory to filter (e.g. docs).",
        },
      },
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, config } = await resolveWorkspace(ctx);
      const state = await loadState(repoRoot);
      const directory = typeof params.directory === "string" ? params.directory.trim() : undefined;
      const docs = await discoverWorkspaceDocs(repoRoot, config, state, directory || undefined);
      if (params.format === "json") {
        return { content: [{ type: "text", text: JSON.stringify(docs) }], details: { docs } };
      }
      const tsvCell = (value: string) => value.replace(/[\r\n\t]/g, " ");
      const rows = docs.map((doc) => [
        tsvCell(doc.path),
        doc.surface,
        doc.planExists ? "yes" : "no",
        doc.writerTurnCount,
        tsvCell([
          ...(doc.manualEditSinceLastWrite ? ["manual-edit"] : []),
          ...doc.lastReviewFlags,
        ].join(",") || "-"),
      ].join("\t"));
      return {
        content: [{
          type: "text",
          text: rows.length ? ["path\tsurface\tbrief\twriterTurns\tflags", ...rows].join("\n") : "(no markdown docs found)",
        }],
        details: { docCount: docs.length },
      };
    },
  });

  pi.registerTool({
    name: "proser_read_doc",
    label: "Read Document",
    description:
      "Read any markdown documentation file in the repository (target doc or peer doc). Pass `doc` explicitly when working across multiple documents or when no focus doc is pinned.",
    parameters: {
      type: "object",
      properties: {
        doc: {
          type: "string",
          description: "Repo-relative markdown path or configured doc slug (e.g. README.md, docs/getting-started.md).",
        },
      },
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const target = await resolveTargetDoc(
        ctx,
        typeof params.doc === "string" ? params.doc : undefined,
      );
      if (!target.ok) {
        return {
          content: [{ type: "text", text: target.message }],
          details: { error: "missing_doc", availableDocs: target.availableDocs },
        };
      }
      const content =
        (await readTextIfExists(path.resolve(target.repoRoot, target.entry.target))) ??
        `(target document does not exist yet: ${target.entry.target})`;
      return {
        content: [{ type: "text", text: content }],
        details: { target: target.entry.target, surface: target.entry.surface },
      };
    },
  });

  pi.registerTool({
    name: "proser_git_diff",
    label: "Git Status & Markdown Diff",
    description:
      "Read-only git visibility for interactive mode: returns current branch, compact git status, and unified diff scoped strictly to markdown documentation files (never dumps raw source code diffs).",
    parameters: {
      type: "object",
      properties: {
        doc: {
          type: "string",
          description:
            "Optional markdown file path or doc slug to diff (defaults to all modified *.md files).",
        },
        staged: {
          type: "boolean",
          description: "Inspect staged changes (--cached) instead of working-tree diff (default: false).",
        },
      },
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, config } = await resolveWorkspace(ctx);
      const exec = options?.execOverride ?? defaultGitExec;
      const explicitDoc = typeof params.doc === "string" ? params.doc.trim() : "";

      let diffPathspecs = ["*.md", "*.mdx"];
      if (explicitDoc) {
        const resolved = resolveDocEntry(config, explicitDoc);
        const relTarget = resolved.entry.target.replace(/\\/g, "/").replace(/^\.\//, "");
        resolveSafeRepoFile(repoRoot, relTarget);
        if (!/\.(md|mdx)$/i.test(relTarget)) {
          return {
            content: [
              {
                type: "text",
                text: `proser_git_diff only diffs markdown files (.md/.mdx), not "${relTarget}". Use proser_investigate_code or proser_delegate_paseo to inspect source code changes.`,
              },
            ],
            details: { error: "non_markdown_path", path: relTarget },
          };
        }
        diffPathspecs = [relTarget];
      }

      const staged = params.staged === true;
      const safeRun = async (args: string[]): Promise<string | null> => {
        try {
          const { stdout } = await exec("git", args, { cwd: repoRoot });
          return stdout.trimEnd();
        } catch {
          return null;
        }
      };

      const branch = await safeRun(["rev-parse", "--abbrev-ref", "HEAD"]);
      if (branch === null) {
        return {
          content: [{ type: "text", text: `[workspace: ${repoRoot} @ unknown]\nGit status and diff are unavailable.` }],
          details: { available: false },
        };
      }

      const status = (await safeRun(["status", "--short"])) ?? "";
      const diffArgs = ["diff", ...(staged ? ["--cached"] : []), "--", ...diffPathspecs];
      const rawDiff = (await safeRun(diffArgs)) ?? "";
      const maxDiffChars = 16_000;
      const diffText =
        rawDiff.length > maxDiffChars
          ? `${rawDiff.slice(0, maxDiffChars)}\n... (diff truncated at ${maxDiffChars} chars)`
          : rawDiff;

      const diffPathspecLabel = diffPathspecs.join(", ");
      const sections = [
        `[workspace: ${repoRoot} @ ${branch || "unknown"}]`,
        `Status:\n${status || "(clean working tree)"}`,
        `Markdown diff (${staged ? "staged" : "working tree"}, pathspec=${diffPathspecLabel}):\n${diffText || "(no markdown diff)"}`,
      ];

      return {
        content: [{ type: "text", text: sections.join("\n\n") }],
        details: { branch, status, diffPathspec: diffPathspecLabel, staged },
      };
    },
  });

  pi.registerTool({
    name: "proser_set_workspace",
    label: "Switch Workspace / Worktree",
    description:
      "Switch Proser's active repository root to another directory or git worktree (absolute path or relative to the current workspace root). Use when moving off a root checkout on main into a branch worktree.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Target workspace or worktree directory (e.g. .claude/worktrees/feat-docs or /abs/path).",
        },
      },
      required: ["path"],
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const rawPath = String(params.path ?? "").trim();
      if (!rawPath) {
        return {
          content: [{ type: "text", text: "Provide a non-empty directory `path`." }],
          details: { ok: false },
        };
      }
      const resolved = path.resolve(getRepoRoot(ctx), rawPath);
      try {
        const info = await stat(resolved);
        if (!info.isDirectory()) {
          return {
            content: [{ type: "text", text: `Directory not found (path is not a directory): ${resolved}` }],
            details: { ok: false, path: resolved },
          };
        }
      } catch {
        return {
          content: [{ type: "text", text: `Directory not found: ${resolved}` }],
          details: { ok: false, path: resolved },
        };
      }

      repoRootOverride = resolved;
      focusedDoc = undefined;
      persistWorkspace(ctx);
      const { config, paseoEnabled } = await resolveWorkspace(ctx);
      syncActiveTools(paseoEnabled);
      ctx.ui?.setStatus?.("proser", formatStatusBar(paseoEnabled));

      const exec = options?.execOverride ?? defaultGitExec;
      let branch = "unknown";
      try {
        const res = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: resolved });
        branch = res.stdout.trim() || "unknown";
      } catch {
        // Non-git directory
      }

      const state = await loadState(resolved);
      const docs = await discoverWorkspaceDocs(resolved, config, state);
      return {
        content: [
          {
            type: "text",
            text: `Switched Proser workspace to ${resolved} (branch: ${branch}, ${docs.length} docs discovered).`,
          },
        ],
        details: { ok: true, workspaceRoot: resolved, branch, docCount: docs.length },
      };
    },
  });

  pi.registerTool({
    name: "proser_read_plan",
    label: "Read Editorial Brief",
    description: "Read the optional editorial brief/plan for a document.",
    parameters: {
      type: "object",
      properties: {
        doc: {
          type: "string",
          description: "Repo-relative markdown path or doc slug (required unless a focus doc is pinned).",
        },
      },
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const target = await resolveTargetDoc(
        ctx,
        typeof params.doc === "string" ? params.doc : undefined,
      );
      if (!target.ok) {
        return {
          content: [{ type: "text", text: target.message }],
          details: { error: "missing_doc", availableDocs: target.availableDocs },
        };
      }
      const planRel = target.entry.plan ?? `.proser/plans/${target.slug}.plan.md`;
      const content =
        (await readTextIfExists(path.resolve(target.repoRoot, planRel))) ??
        `(no editorial brief written yet at ${planRel})`;
      return { content: [{ type: "text", text: content }], details: { planPath: planRel } };
    },
  });

  pi.registerTool({
    name: "proser_write_plan",
    label: "Write Editorial Brief",
    description:
      "Write or update the optional editorial brief (.plan.md) for a document. Freeform and terse; rejects negative-constraint feedback graveyards.",
    parameters: {
      type: "object",
      properties: {
        content: { type: "string", description: "Complete markdown content of the brief." },
        doc: {
          type: "string",
          description: "Repo-relative markdown path or doc slug (required unless a focus doc is pinned).",
        },
      },
      required: ["content"],
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const target = await resolveTargetDoc(
        ctx,
        typeof params.doc === "string" ? params.doc : undefined,
      );
      if (!target.ok) {
        return {
          content: [{ type: "text", text: target.message }],
          details: { error: "missing_doc", availableDocs: target.availableDocs },
        };
      }
      const planRel = target.entry.plan ?? `.proser/plans/${target.slug}.plan.md`;
      const content = String(params.content ?? "");
      const lint = lintPlan(content, resolvePlanLintOptions(target.config, target.entry.surface));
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
      const absolutePath = path.resolve(target.repoRoot, planRel);
      await writeFileAtomic(absolutePath, `${content.trimEnd()}\n`);
      const workspace = await describeWorkspace(target.repoRoot);
      return {
        content: [
          {
            type: "text",
            text: [
              workspace,
              `Updated editorial brief at ${absolutePath}.`,
              ...lint.warnings.map(({ message }) => message),
            ].join("\n"),
          },
        ],
        details: { valid: true, planPath: planRel, absolutePath, warnings: lint.warnings },
      };
    },
  });

  pi.registerTool({
    name: "proser_update_guide",
    label: "Update Editorial Guide",
    description: "Replace a repository editorial guide under .proser with the complete markdown content.",
    parameters: {
      type: "object",
      properties: {
        file: {
          type: "string",
          description: "TASTE.md, WRITER.md, REVIEW.md, CURATOR.md, PLANS.md, or surfaces/<name>.md.",
          pattern: EDITORIAL_GUIDE_PATH.source,
        },
        content: { type: "string", description: "Complete markdown content of the guide." },
      },
      required: ["file", "content"],
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { file, content } = params;
      const reject = (text: string) => ({
        content: [{ type: "text" as const, text }],
        details: { ok: false },
      });
      if (typeof file !== "string" || !EDITORIAL_GUIDE_PATH.test(file)) {
        return reject("Choose a named editorial guide or a surfaces/<name>.md file.");
      }
      if (typeof content !== "string") return reject("Provide the full guide as markdown.");

      const { repoRoot, config } = await resolveWorkspace(ctx);
      const writeResult = await validateAndWriteProserGuide({
        repoRoot,
        config,
        relativeFile: file,
        content,
      });
      if (!writeResult.ok) return reject(writeResult.error);
      return {
        content: [
          {
            type: "text",
            text: [`Updated editorial guide at ${writeResult.absolutePath}.`, ...writeResult.warnings].join("\n"),
          },
        ],
        details: { ok: true, absolutePath: writeResult.absolutePath, warnings: writeResult.warnings },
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
        doc: { type: "string", description: "Optional doc slug or repo-relative path to associate the fact card with." },
      },
      required: ["question"],
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, config } = await resolveWorkspace(ctx);
      const explicitDoc = typeof params.doc === "string" ? params.doc.trim() : undefined;
      const docArg = explicitDoc || focusedDoc;
      const resolved = docArg ? resolveDocEntry(config, docArg) : undefined;
      const slug = resolved?.slug ?? "workspace";
      const targetPath = resolved?.entry.target ?? "";
      const question = String(params.question ?? "").trim();
      const scan = await runStaticScan(repoRoot, targetPath, resolveStaticScanOptions(config));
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
      "Interactive-only optional tool: delegate to a Paseo coding agent in this repository. Use access='read_only' (default) to investigate code mechanics or verify commands/flags/defaults without pulling raw source files into Curator context. Use access='write' ONLY when the user explicitly requests a coding, build/test, or git action (e.g. committing changes, opening a PR, or fixing source code); never use it to bypass proser_dispatch_writer for prose edits.",
    defaultActive: false,
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Concrete investigation question (read_only) or explicit user-requested coding/git task (write) for the Paseo coding agent.",
        },
        access: {
          type: "string",
          enum: ["read_only", "write"],
          description:
            "Delegation scope: 'read_only' (default) for non-mutating research/verification, or 'write' ONLY for explicit user-requested git/coding actions.",
        },
        doc: { type: "string", description: "Optional doc slug or repo-relative path for context." },
        provider: {
          type: "string",
          description: "Optional Paseo coding provider override (e.g. codex or antigravity; never proser).",
        },
        model: {
          type: "string",
          description: "Optional model override for the Paseo coding agent (e.g. gpt-5.4).",
        },
        thinking: {
          type: "string",
          description: "Optional thinking/reasoning level for the Paseo coding agent (e.g. low, medium, high).",
        },
        mode: { type: "string", description: "Optional Paseo agent mode (e.g. plan or auto)." },
        workspace: { type: "string", description: "Optional Paseo workspace ID." },
        structured_fact_card: {
          type: "boolean",
          description: "Request a structured JSON fact card (default: true for read_only, false for write).",
        },
      },
      required: ["task"],
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, config } = await resolveWorkspace(ctx);
      const explicitDoc = typeof params.doc === "string" ? params.doc.trim() : undefined;
      const docArg = explicitDoc || focusedDoc;
      const resolved = docArg ? resolveDocEntry(config, docArg) : undefined;
      const slug = resolved?.slug ?? "workspace";
      const targetPath = resolved?.entry.target ?? "";
      const task = String(params.task ?? "").trim();
      const access: PaseoDelegationAccess =
        params.access === "write" ? "write" : "read_only";
      const mergedPaseo = {
        ...(config.paseo ?? {}),
        ...(config.investigator?.paseo ?? {}),
        ...(typeof params.provider === "string" && params.provider.trim()
          ? { provider: params.provider.trim() }
          : {}),
        ...(typeof params.model === "string" && params.model.trim()
          ? { model: params.model.trim() }
          : {}),
        ...(typeof params.thinking === "string" && params.thinking.trim()
          ? { thinking: params.thinking.trim() }
          : {}),
        ...(typeof params.mode === "string" && params.mode.trim()
          ? { mode: params.mode.trim() }
          : {}),
        ...(typeof params.workspace === "string" && params.workspace.trim()
          ? { workspace: params.workspace.trim() }
          : {}),
      };
      if (mergedPaseo.provider?.toLowerCase() === "proser") {
        return {
          content: [
            {
              type: "text",
              text: 'Cannot delegate to provider "proser" from inside Proser. Pass a coding provider such as "codex" or "antigravity".',
            },
          ],
          details: { error: "invalid_delegate_provider", provider: mergedPaseo.provider },
        };
      }
      const scan = await runStaticScan(repoRoot, targetPath, resolveStaticScanOptions(config));
      const structured =
        typeof params.structured_fact_card === "boolean"
          ? params.structured_fact_card
          : access === "read_only";
      const { rawOutput, factCard } = await runPaseoDelegation({
        repoRoot,
        question: task,
        access,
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
        details: { docSlug: slug, access, factCard: structured ? factCard : undefined },
      };
    },
  });

  pi.registerTool({
    name: "proser_dispatch_writer",
    label: "Dispatch Writer",
    description:
      "Draft or revise a document from the agreed editorial direction. Automatic routing can use a Curator fork, a fresh Writer, or both.",
    parameters: {
      type: "object",
      properties: {
        doc: {
          type: "string",
          description: "Repo-relative markdown path or doc slug to write (required unless a focus doc is pinned).",
        },
        strategy: {
          type: "string",
          enum: ["auto", ...DRAFT_STRATEGIES],
          description: "Choose automatic routing, a Curator fork, parallel drafts, or a fresh Writer.",
        },
        tonal_correction: {
          type: "boolean",
          description: "Set for a correction to the previous draft’s tone or voice.",
        },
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
        provider: {
          type: "string",
          description: "Optional LLM provider override for this Writer pass (e.g. google-ai-ultra).",
        },
        model: {
          type: "string",
          description:
            "Optional model override for this Writer pass (model ID or provider/model from availablePiModels).",
        },
        reasoning: {
          type: "string",
          enum: ["none", "low", "medium", "high"],
          description: "Optional reasoning effort override for this Writer pass.",
        },
      },
      required: ["lifecycle", "steer_prompt"],
    },
    async execute(_id, params, signal, _upd, ctx) {
      const target = await resolveTargetDoc(
        ctx,
        typeof params.doc === "string" ? params.doc : undefined,
      );
      if (!target.ok) {
        return {
          content: [{ type: "text", text: target.message }],
          details: { error: "missing_doc", availableDocs: target.availableDocs },
        };
      }
      const { repoRoot, slug, entry } = target;
      return withDocLock(repoRoot, slug, async () => {
        const baseConfig = applyPerCallRoleOverride(target.config, ["writer"], params, ctx);
        const config = withCrossFamilyRole(baseConfig, "writer", ctx, ctx.model?.provider, entry.surface);
        const lifecycle = String(params.lifecycle) as WriterLifecycleMode;
        const targetSection = typeof params.target_section === "string" ? params.target_section : undefined;
        const section = lifecycle === "fresh_section" ? targetSection : undefined;
        const steerPrompt = String(params.steer_prompt ?? "");
        const peerDocs = Array.isArray(params.peer_docs) ? params.peer_docs.map(String) : undefined;
        const llm = getLlm(ctx);

        const preWriteDiff = await captureManualIdeDiff(repoRoot, slug, entry.target).catch(() => "");
        if (preWriteDiff) {
          const diffKey = `${repoRoot}:${slug}`;
          const diffHash = sha256(preWriteDiff);
          if (observedDiffHashes.get(diffKey) !== diffHash) {
            observedDiffHashes.set(diffKey, diffHash);
            trackBackgroundObservation(
              observeManualIdeDiff({
                repoRoot,
                unifiedDiff: preWriteDiff,
                surface: entry.surface,
                docPath: entry.target,
                config,
                llm,
                ctx,
              }),
              "taste observation (pre-write manual IDE diff)",
            );
          }
        }

        const absolutePath = path.resolve(repoRoot, entry.target);
        if (await isShadowRubricPath(repoRoot, absolutePath)) {
          throw new Error("Select a document outside the Shadow Rubric.");
        }
        const beforeOnDisk = await readTextIfExists(absolutePath);
        const before = beforeOnDisk ?? "";
        const state = (await loadState(repoRoot)).docs[slug];
        const classify = createDraftClassifier(ctx, signal);
        const fork = getFork(ctx, signal);
        const explicitStrategy = DRAFT_STRATEGIES.find((item) => item === params.strategy);
        const routed = explicitStrategy ?? await routeDraftStrategy({
            lifecycle, surface: entry.surface, targetSection,
            latestUserTurn: latestUserTurn || steerPrompt,
            writerTurnCount: state?.writerTurnCount ?? 0,
            consecutiveTonalRevisions: state?.consecutiveTonalRevisions ?? 0,
          }, classify);
        const strategy: DraftDispatchStrategy = fork ? routed : "fresh_only";
        const useFreshLifecycle = routed === "fork_and_fresh" || explicitStrategy === "fresh_only" ||
          (routed === "fresh_only" && Boolean(fork)) || (state?.consecutiveTonalRevisions ?? 0) >= 2;
        const tonalCorrection = params.tonal_correction === true;
        const freshInputs = { repoRoot, docSlug: slug, docConfig: entry, config, llm, peerDocs, tonalCorrection };
        const fresh = () => runZeroContextWriter({
          ...freshInputs,
          lifecycle: useFreshLifecycle ? section ? "fresh_section" : "fresh_doc" : lifecycle,
          anchored: params.anchored !== false, targetSection,
          steerPrompt, background: typeof params.background === "string" ? params.background : undefined,
          dryRun: true,
        });
        const draftFork = async (): Promise<WriterRunResult> => {
          const parsed = await runForkDrafter({
            ...fork!, repoRoot, docConfig: entry, direction: steerPrompt, targetSection: section,
          });
          const turnCount = lifecycle === "continue" ? (state?.writerTurnCount ?? 0) + 1 : 1;
          if (parsed.status === "needs_info") {
            return { status: "needs_info", before, after: before, lifecycle, turnCount, gaps: parsed.gaps };
          }
          const after = assembleForkDraft(before, parsed.markdown, section);
          return {
            status: "ok", before, after, lifecycle, turnCount, gaps: parsed.gaps, passage: parsed.markdown,
            publish: async () => {
              const planContent = entry.plan
                ? await readTextIfExists(path.resolve(repoRoot, entry.plan)) : null;
              await publishWriterDraft({
                repoRoot, docSlug: slug, docConfig: entry, markdown: after, turnCount, planContent,
                consecutiveTonalRevisions: tonalCorrection
                  ? (state?.consecutiveTonalRevisions ?? 0) + 1
                  : 0,
              });
            },
          };
        };
        const [forkResult, freshResult] = await Promise.allSettled([
          strategy === "fresh_only" ? undefined : draftFork(),
          strategy === "fork_only" ? undefined : fresh(),
        ]);
        signal?.throwIfAborted();
        const a = forkResult.status === "fulfilled" ? forkResult.value : undefined;
        const b = freshResult.status === "fulfilled" ? freshResult.value : undefined;
        let compiled = b?.status === "ok" ? b : a ?? b;
        if (!compiled) {
          throw forkResult.status === "rejected" ? forkResult.reason
            : freshResult.status === "rejected" ? freshResult.reason : new Error("No drafts were produced.");
        }
        const verdicts: string[] = [];
        if (forkResult.status === "rejected" || freshResult.status === "rejected") {
          verdicts.push(forkResult.status === "rejected" ? "Curator fork failed." : "Fresh Writer failed.");
        }
        const scanOptions = resolveStaticScanOptions(config);
        if (compiled.status === "ok") {
          const bothDrafted = a?.status === "ok" && b?.status === "ok";
          const pairwise = bothDrafted && !await draftsCollapsed(a.after, b.after, classify);
          const gate = (config.review?.preFlightGate ?? (
            lifecycle === "fresh_doc" || compiled.lifecycle === "fresh_doc" ||
            isLeadSection(section ?? "") || bothDrafted || config.review?.classifierTriage === true
          ));
          if (pairwise || gate) {
            const reviewerConfig = withCrossFamilyRole(config, "critic", ctx,
              [
                ...(a?.status === "ok" && (pairwise || compiled === a) && fork ? [fork.provider] : []),
                ...(b?.status === "ok" && (pairwise || compiled === b) ? [config.roles.writer!.provider!] : []),
              ], entry.surface);
            const shadowRubric = await renderShadowRubricForReviewer(repoRoot);
            const reviewInputs = { repoRoot, docConfig: entry, config: reviewerConfig, llm, shadowRubric };
            const triage = (draft: string) =>
              classifyDraftSlop(draft, config.review?.classifierTriage ? classify : undefined);
            let winnerTriage;
            if (pairwise && a?.status === "ok" && b?.status === "ok") {
              const [slopTriageA, slopTriageB] = await Promise.all([triage(a.after), triage(b.after)]);
              const review = await runPairwiseReviewer({
                ...reviewInputs, draftA: a.after, draftB: b.after, slopTriageA, slopTriageB,
                telemetryA: analyzeProse(a.after, scanOptions), telemetryB: analyzeProse(b.after, scanOptions),
              });
              compiled = review.winner === "A" ? a : b;
              winnerTriage = compiled === a ? slopTriageA : slopTriageB;
              verdicts.push(`Pairwise review: ${review.winner === "tie" ? "tie, fresh draft selected" : review.margin}.`);
            }
            if (gate) {
              const telemetry = analyzeProse(compiled.after, scanOptions);
              const slopTriage = pairwise ? winnerTriage : await triage(compiled.after);
              const cleanSurgical = !bothDrafted && lifecycle === "continue" && compiled.lifecycle === "continue" &&
                slopTriage && Object.values(slopTriage.scores).every((score) => score < 0.25) &&
                telemetry.advisoryFlags.length === 0 &&
                (await runStaticScan(repoRoot, entry.target, scanOptions, compiled.after)).lintIssues.length === 0;
              const review = await runEditorialCritic({
                ...reviewInputs, draft: compiled.after, telemetry, slopTriage,
              });
              verdicts.push(`Pre-flight review: ${review.status}.`);
              const passage = section ? compiled.passage?.replace(/\s+/g, " ") : undefined;
              const findings = review.findings.filter(({ quote }) =>
                !section || (quote && passage?.includes(quote.replace(/\s+/g, " "))),
              ).slice(0, 2);
              if (!cleanSurgical && review.status === "critique" && findings.length &&
                  (config.review?.maxRepairPasses ?? 1) > 0) {
                const repaired = await runZeroContextWriter({
                  ...freshInputs, lifecycle: section ? "fresh_section" : "fresh_doc",
                  targetSection: section, draftBase: compiled.after, dryRun: true,
                  steerPrompt: findings.map(({ quote, detail, suggestion }) =>
                    [quote, detail, suggestion].filter(Boolean).join("\n"),
                  ).join("\n\n"),
                });
                if (repaired.status === "ok") {
                  compiled = repaired;
                  verdicts.push("Applied one targeted repair.");
                } else {
                  verdicts.push("Repair needs information.");
                }
              }
            }
          }
          signal?.throwIfAborted();
          if ((await readTextIfExists(absolutePath)) !== beforeOnDisk) {
            throw new Error(`Document changed while drafting: ${absolutePath}`);
          }
          await compiled.publish!();
        }

        const workspace = await describeWorkspace(repoRoot);
        if (compiled.status === "needs_info") {
          return {
            content: [
              {
                type: "text",
                text: `${workspace}\nWriter needs more information before updating ${absolutePath}:\n${JSON.stringify(compiled.gaps, null, 2)}`,
              },
            ],
            details: { status: "needs_info", absolutePath, gaps: compiled.gaps },
          };
        }

        const postScan = await runStaticScan(
          repoRoot,
          entry.target,
          scanOptions,
        );
        await saveScanSnapshot(repoRoot, slug, postScan);
        const latestState = await loadState(repoRoot);
        if (latestState.docs[slug]) {
          latestState.docs[slug].lastReviewFlags = Array.from(
            new Set(postScan.lintIssues.map((i) => `lint:${i.kind}`)),
          );
          await saveState(repoRoot, latestState);
        }

        const verdict = verdicts.join(" ");
        const summary = [
          [workspace, verdict].filter(Boolean).join(" "),
          `Updated ${absolutePath} (lifecycle=${compiled.lifecycle}, writerTurnCount=${compiled.turnCount}).`,
          postScan.lintIssues.length > 0
            ? `Static scan: ${postScan.lintIssues.length} issue(s).`
            : "Static scan: 0 issues.",
        ]
          .filter(Boolean)
          .join("\n");

        return {
          content: [{ type: "text", text: summary }],
          details: {
            status: "ok",
            target: entry.target,
            absolutePath,
            strategy,
            verdict,
            lifecycle: compiled.lifecycle,
            turnCount: compiled.turnCount,
            lintIssues: postScan.lintIssues,
            gaps: compiled.gaps,
          },
        };
      });
    },
  });

  pi.registerTool({
    name: "proser_draft_variants",
    label: "Draft Passage Variants",
    description: "Compare three short drafts of the opening or one H2. Saves the candidates for inspection.",
    parameters: {
      type: "object",
      properties: {
        doc: { type: "string", description: "Repo-relative document path or slug." },
        target_section: { type: "string", description: "H2 heading or __lead__ for the opening." },
        steer_prompt: { type: "string", description: "Agreed editorial direction for the passage." },
      },
      required: ["steer_prompt"],
    },
    async execute(_id, params, signal, _upd, ctx) {
      const target = await resolveTargetDoc(ctx, typeof params.doc === "string" ? params.doc : undefined);
      if (!target.ok) {
        return { content: [{ type: "text", text: target.message }], details: { error: "missing_doc" } };
      }
      const fork = getFork(ctx, signal);
      if (!fork) {
        return { content: [{ type: "text", text: "Draft variants require a live Curator request." }],
          details: { error: "missing_fork_context" } };
      }
      const { repoRoot, slug, entry } = target;
      const section = typeof params.target_section === "string" ? params.target_section : "__lead__";
      const current = (await readTextIfExists(path.resolve(repoRoot, entry.target))) ?? "";
      if (!isLeadSection(section) && !extractSectionContext(current, section).found) {
        return { content: [{ type: "text", text: `Section "${section}" was not found in ${entry.target}.` }],
          details: { error: "missing_section" } };
      }
      const config = withCrossFamilyRole(target.config, "writer", ctx, fork.provider, entry.surface);
      const steer = (lens: string) => [
        String(params.steer_prompt ?? ""),
        `Draft only ${isLeadSection(section) ? "the opening" : `the H2 section "${section}"`} in about 100–250 words.`,
        lens,
      ].join("\n\n");
      const fresh = (lens: string) => runZeroContextWriter({
        repoRoot, docSlug: slug, docConfig: entry, config,
        lifecycle: "fresh_section", targetSection: section, dryRun: true,
        steerPrompt: steer(lens), llm: getLlm(ctx),
      });
      const [direct, tension, artifact] = await Promise.all([
        runForkDrafter({
          ...fork, repoRoot, docConfig: entry, targetSection: section,
          direction: steer("Direct definition. Define the subject in the opening sentence."),
        }),
        fresh("Stack tension. Open with the practical engineering tension the subject resolves."),
        fresh("Artifact first. Open with the concrete artifact or result the reader will use."),
      ]);
      signal?.throwIfAborted();
      if (direct.status !== "ok" || tension.status !== "ok" || artifact.status !== "ok") {
        const gaps = [...direct.gaps, ...tension.gaps, ...artifact.gaps];
        return { content: [{ type: "text", text: "The passage variants need more editorial information." }],
          details: { status: "needs_info", gaps } };
      }

      const parent = path.join(repoRoot, ".proser", "variants", slugifyDoc(entry.target));
      await mkdir(parent, { recursive: true });
      const outputDir = await mkdtemp(path.join(parent, "bake-off-"));
      const options = resolveStaticScanOptions(config);
      const variants = await Promise.all([
        { lens: "direct_definition", markdown: direct.markdown },
        { lens: "stack_tension", markdown: tension.passage ?? tension.after },
        { lens: "artifact_first", markdown: artifact.passage ?? artifact.after },
      ].map(async ({ lens, markdown }) => {
        const absolutePath = path.join(outputDir, `${lens}.md`);
        await writeFileAtomic(absolutePath, `${markdown}\n`);
        return { lens, absolutePath, excerpt: markdown.slice(0, 400), telemetry: analyzeProse(markdown, options) };
      }));
      const text = variants.map(({ lens, absolutePath, excerpt, telemetry }) =>
        `${lens} (${telemetry.wordCount} words, ${telemetry.advisoryFlags.length} advisory flags)\n${excerpt}\n${absolutePath}`,
      ).join("\n\n");
      return { content: [{ type: "text", text }], details: { status: "ok", variants } };
    },
  });

  pi.registerTool({
    name: "proser_critique_doc",
    label: "Critique Document",
    description:
      "Run an independent 3rd-party senior editorial critic (and/or blind cold-reader) against a document to catch mechanical compliance, bolted-on caveats, jargon, or structural blind spots.",
    parameters: {
      type: "object",
      properties: {
        doc: {
          type: "string",
          description: "Repo-relative markdown path or doc slug (required unless a focus doc is pinned).",
        },
        mode: {
          type: "string",
          enum: ["editorial", "cold_read", "both"],
          description: "Review lens to run (default: editorial).",
        },
        provider: {
          type: "string",
          description: "Optional LLM provider override for this critique pass.",
        },
        model: {
          type: "string",
          description:
            "Optional model override for this critique pass (model ID or provider/model from availablePiModels).",
        },
        reasoning: {
          type: "string",
          enum: ["none", "low", "medium", "high"],
          description: "Optional reasoning effort override for this critique pass.",
        },
      },
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const target = await resolveTargetDoc(
        ctx,
        typeof params.doc === "string" ? params.doc : undefined,
      );
      if (!target.ok) {
        return {
          content: [{ type: "text", text: target.message }],
          details: { error: "missing_doc", availableDocs: target.availableDocs },
        };
      }
      const { repoRoot, slug, entry } = target;
      const config = applyPerCallRoleOverride(
        target.config,
        ["critic", "coldReader"],
        params,
        ctx,
      );
      const mode = typeof params.mode === "string" ? params.mode : "editorial";
      const llm = getLlm(ctx);

      let shadowRubric: string | null = null;
      if (mode === "editorial" || mode === "both") {
        const [rubricEntries, docText] = await Promise.all([
          loadShadowRubric(repoRoot),
          readTextIfExists(path.resolve(repoRoot, entry.target)),
        ]);
        if (rubricEntries.length > 0) {
          const filtered = await filterShadowRubricForReviewer({
            entries: rubricEntries,
            surface: entry.surface,
            opening: docText?.slice(0, 1_200),
            config,
            ctx,
          });
          shadowRubric = filtered.rendered || null;
        }
      }

      const [critic, coldRead] = await Promise.all([
        mode === "editorial" || mode === "both"
          ? runEditorialCritic({ repoRoot, docConfig: entry, config, llm, shadowRubric })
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
            text: JSON.stringify({ target: entry.target, critic, coldRead }, null, 2),
          },
        ],
        details: { target: entry.target, critic, coldRead },
      };
    },
  });

  pi.registerCommand("proser-cwd", {
    description: "Show or switch Proser's active workspace/worktree root (/proser-cwd [path])",
    async handler(args, ctx) {
      const next = args.trim();
      if (!next) {
        ctx.ui?.notify?.(`Active Proser workspace: ${getRepoRoot(ctx)}`, "info");
        return;
      }
      const resolved = path.resolve(getRepoRoot(ctx), next);
      try {
        const info = await stat(resolved);
        if (!info.isDirectory()) {
          ctx.ui?.notify?.(`Not a directory: ${resolved}`, "error");
          return;
        }
      } catch {
        ctx.ui?.notify?.(`Directory not found: ${resolved}`, "error");
        return;
      }
      repoRootOverride = resolved;
      focusedDoc = undefined;
      persistWorkspace(ctx);
      const { paseoEnabled } = await resolveWorkspace(ctx);
      syncActiveTools(paseoEnabled);
      ctx.ui?.setStatus?.("proser", formatStatusBar(paseoEnabled));
      ctx.ui?.notify?.(`Switched Proser workspace to ${resolved}`, "info");
    },
  });

  pi.registerCommand("proser-doc", {
    description:
      "Pin a default focus document or return to workspace-wide mode (usage: /proser-doc <path|clear>)",
    async handler(args, ctx) {
      const next = args.trim();
      const { config, paseoEnabled } = await resolveWorkspace(ctx);
      if (!next) {
        const current = focusedDoc ? resolveDocEntry(config, focusedDoc).entry.target : undefined;
        ctx.ui?.notify?.(
          current
            ? `Focused Proser doc: ${current} (multi-doc still available via doc param)`
            : "Proser is in workspace-wide multi-doc mode (no single doc pinned).",
          "info",
        );
        return;
      }
      if (next.toLowerCase() === "clear" || next.toLowerCase() === "none") {
        focusedDoc = undefined;
        persistWorkspace(ctx);
        ctx.ui?.setStatus?.("proser", formatStatusBar(paseoEnabled));
        ctx.ui?.notify?.("Cleared pinned doc. Proser is now in workspace-wide multi-doc mode.", "info");
        return;
      }
      focusedDoc = next;
      persistWorkspace(ctx);
      const { entry } = resolveDocEntry(config, next);
      ctx.ui?.setStatus?.("proser", formatStatusBar(paseoEnabled, entry.target));
      ctx.ui?.notify?.(`Pinned default Proser doc to ${entry.target}`, "info");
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
        const { paseoEnabled } = await resolveWorkspace(ctx);
        paseoEnabledOverride = !paseoEnabled;
      }
      persistWorkspace(ctx);
      const { config, paseoEnabled } = await resolveWorkspace(ctx);
      syncActiveTools(paseoEnabled);
      const resolvedFocus = focusedDoc ? resolveDocEntry(config, focusedDoc).entry.target : undefined;
      ctx.ui?.setStatus?.("proser", formatStatusBar(paseoEnabled, resolvedFocus));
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
          : "We're aligned. Dispatch the Writer now to apply the agreed changes.",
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
    description: "Run an independent 3rd-party editorial critique (optional doc path)",
    handler(args) {
      const docArg = args.trim();
      pi.sendUserMessage?.(
        docArg
          ? `Run proser_critique_doc (mode: 'editorial', doc: '${docArg}') and share your candid reaction before making any edits.`
          : "Run proser_critique_doc (mode: 'editorial') on the document we're discussing and share your candid reaction before making any edits.",
      );
    },
  });

  pi.registerCommand("proser-recalibrate", {
    description:
      "Distill locked invariants and session traps into a fresh-eyes Curator handoff (/proser-recalibrate [--neutral|--diagnostic] [note])",
    async handler(args, ctx) {
      const { mode, userNote } = parseRecalibrateArgs(args);

      if (ctx.compact) {
        pendingRecalibration = { mode, userNote };
        ctx.compact({
          ...(userNote ? { customInstructions: userNote } : {}),
          onComplete: () => {
            pendingRecalibration = null;
          },
          onError: (error) => {
            pendingRecalibration = null;
            ctx.ui?.notify?.(`Recalibration compaction failed: ${error.message}`, "error");
          },
        });
        return;
      }

      try {
        const transcript = ctx.sessionManager?.getBranch() ?? [];
        const result = await runEditorialRecalibration(ctx, {
          transcript,
          mode,
          userNote,
        });
        const savedLabel = result.relativeHandoffPath ?? result.handoffPath ?? "handoff";
        ctx.ui?.notify?.(
          `Editorial recalibration (${result.mode}, ~${result.estimatedTokens} tokens) saved to ${savedLabel}`,
          "info",
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.ui?.notify?.(`Editorial recalibration failed: ${message}`, "error");
      }
    },
  });

  pi.registerCommand("proser-taste", {
    description:
      "Inspect, promote, or dismiss learned Shadow Rubric entries (/proser-taste [list|promote <id> [exemplar|taste] [surface]|dismiss <id>])",
    async handler(args, ctx) {
      const { repoRoot, config } = await resolveWorkspace(ctx);
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const action = (tokens[0] ?? "list").toLowerCase();

      if (action === "list") {
        const entries = await loadShadowRubric(repoRoot);
        const ranked = listShadowRubricEntries(entries);
        if (ranked.length === 0) {
          ctx.ui?.notify?.("Shadow Rubric is empty (no active or hypothesis entries).", "info");
          return;
        }
        const lines = ranked.map(({ entry, readyForPromotion }) => {
          const pct = Math.round(entry.confidence * 100);
          const badge = readyForPromotion ? " [ready to promote]" : "";
          const poles = [
            entry.lowPoleRejected ? `low-rejected="${entry.lowPoleRejected}"` : "",
            entry.highPoleRejected ? `high-rejected="${entry.highPoleRejected}"` : "",
          ]
            .filter(Boolean)
            .join("; ");
          return `- ${entry.id} (${entry.status}, evidence=${entry.evidenceCount}, conf=${pct}%)${badge}: ${entry.axis} -> ${entry.targetSweetSpot}${poles ? ` [${poles}]` : ""}`;
        });
        ctx.ui?.notify?.(`Shadow Rubric (${ranked.length}):\n${lines.join("\n")}`, "info");
        return;
      }

      if (action === "dismiss") {
        const id = tokens[1]?.trim();
        if (!id) {
          ctx.ui?.notify?.("Usage: /proser-taste dismiss <id>", "warning");
          return;
        }
        const entries = await loadShadowRubric(repoRoot);
        const { entries: next, removed } = dismissShadowEntry(entries, id);
        if (!removed) {
          ctx.ui?.notify?.(`Shadow Rubric entry not found: ${id}`, "warning");
          return;
        }
        await saveShadowRubric(repoRoot, next);
        ctx.ui?.notify?.(`Dismissed Shadow Rubric entry "${removed.id}" (${removed.axis}).`, "info");
        return;
      }

      if (action === "promote") {
        const rest = tokens.slice(1);
        const force = rest.includes("--force");
        const positional = rest.filter((token) => token !== "--force");
        const id = positional[0]?.trim();
        if (!id) {
          ctx.ui?.notify?.("Usage: /proser-taste promote <id> [exemplar|taste] [surface]", "warning");
          return;
        }

        const entries = await loadShadowRubric(repoRoot);
        const target = entries.find((entry) => entry.id === id);
        if (!target) {
          ctx.ui?.notify?.(`Shadow Rubric entry not found: ${id}`, "warning");
          return;
        }
        if (target.status === "promoted") {
          ctx.ui?.notify?.(`Shadow Rubric entry "${id}" is already promoted.`, "info");
          return;
        }
        if (target.evidenceCount < 2 && !force) {
          ctx.ui?.notify?.(
            `Shadow Rubric entry "${id}" only has ${target.evidenceCount} evidence (needs >= 2 to be cross-verified). Pass --force to promote anyway.`,
            "warning",
          );
          return;
        }

        const rawMode = positional[1]?.toLowerCase();
        const promoteAsExemplar = rawMode === "exemplar" || rawMode === "--exemplar";
        const explicitSurface = positional[2]?.trim().toLowerCase();
        const focusedSurface = focusedDoc ? resolveDocEntry(config, focusedDoc).entry.surface : undefined;
        const surface = (explicitSurface || target.surfaces?.[0] || focusedSurface || "guide").trim();

        let relativeFile: string;
        let nextContent: string;

        if (promoteAsExemplar) {
          if (!SAFE_EXEMPLAR_SURFACE.test(surface)) {
            ctx.ui?.notify?.(`Invalid exemplar surface name: "${surface}".`, "error");
            return;
          }
          relativeFile = `exemplars/${surface}.md`;
          const existing = await readTextIfExists(path.join(repoRoot, ".proser", relativeFile));
          const snippet = `## ${target.axis}\n\n${target.targetSweetSpot}`;
          nextContent = existing?.trim()
            ? `${existing.trimEnd()}\n\n${snippet}`
            : `# ${surface} voice exemplars\n\n${snippet}`;
        } else {
          relativeFile = "TASTE.md";
          const existing = await readTextIfExists(path.join(repoRoot, ".proser", relativeFile));
          const principleLine = `- **${target.axis}:** ${target.targetSweetSpot}`;
          nextContent = existing?.trim()
            ? `${existing.trimEnd()}\n${principleLine}`
            : `# Taste\n\n${principleLine}`;
        }

        const writeResult = await validateAndWriteProserGuide({
          repoRoot,
          config,
          relativeFile,
          content: nextContent,
        });
        if (!writeResult.ok) {
          ctx.ui?.notify?.(`Promotion blocked by guide hygiene guard: ${writeResult.error}`, "error");
          return;
        }

        const { entries: nextEntries } = markShadowEntryPromoted(entries, id);
        await saveShadowRubric(repoRoot, nextEntries);
        ctx.ui?.notify?.(
          `Promoted "${target.id}" (${target.axis}) to ${writeResult.absolutePath}.`,
          "info",
        );
        return;
      }

      ctx.ui?.notify?.("Usage: /proser-taste [list|promote <id> [exemplar|taste] [surface]|dismiss <id>]", "warning");
    },
  });

  pi.registerCommand("proser-status", {
    description: "Show workspace Proser documents, Writer session telemetry, and Paseo status",
    async handler(_args, ctx) {
      const { repoRoot, config, paseoEnabled } = await resolveWorkspace(ctx);
      const state = await loadState(repoRoot);
      const docs = await discoverWorkspaceDocs(repoRoot, config, state);
      const focusLabel = focusedDoc
        ? resolveDocEntry(config, focusedDoc).entry.target
        : "workspace-wide (multi-doc)";
      const docSummary =
        docs.length === 0
          ? "no docs discovered"
          : docs
              .slice(0, 6)
              .map((d) => `${d.path}(${d.surface}, turns:${d.writerTurnCount})`)
              .join(", ") + (docs.length > 6 ? `, +${docs.length - 6} more` : "");
      ctx.ui?.notify?.(
        `Focus: ${focusLabel} | Docs: ${docSummary} | Paseo tool: ${paseoEnabled ? "on" : "off"}`,
        "info",
      );
    },
  });
}

export default function proserPiExtension(pi: PiExtensionApiLike): void {
  registerProserPiExtension(pi);
}
