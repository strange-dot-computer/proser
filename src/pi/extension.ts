import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { captureExemplar, extractExemplarPairs, queueExemplars, readPendingExemplars, retrieveExemplars, type Exemplar } from "../workspace/exemplars.js";
import { formatReviewAndFix, reviewAndFixDocument, saveDocumentBaseline } from "../roles/review-and-fix.js";
import { runLintPipeline, runLintPipelineWithScan } from "../roles/lint-pipeline.js";
import { formatGuideDoctorReport, runGuideDoctor } from "../roles/guide-doctor.js";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { aborted, promisify } from "node:util";
import {
  getCurrentSystemMessage,
  type AssistantMessage,
  type Context,
  type Message,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";
import { bootstrapWorkspace } from "../roles/bootstrap.js";
import { COMPARE_HEADER_COPY } from "../tui/copy.js";
import { describeReviewRound, listPendingHumanReviews, markHumanReviewIngested, pendingReviewRounds, readHumanReviewCandidate } from "../workspace/human-review.js";
import { createDraftClassifier, createPiAwareLlmClient } from "./model-bridge.js";
import { PiAiClient } from "../llm/pi-ai-client.js";
import { formatNumberedExcerpt } from "../markdown/blocks.js";
import { formatNumberedMarkdown, extractBlockContext, extractPlanInvariants, extractSpanContext, isLeadSection, extractSectionContext, normalizeHeading, parseMarkdownSections } from "../markdown/sections.js";
import { lintPlan } from "../plan/linter.js";
import { runBlindColdReader } from "../roles/cold-reader.js";
import {
  classifyDraftSlop,
  isQuoteGroundedInDoc,
  normalizeForQuoteMatch,
  renderShadowRubricForReviewer,
  runEditorialCritic,
  runPairwiseReviewer,
} from "../roles/critic.js";
import {
  assembleForkDraft,
  draftsCollapsed,
  runForkDrafter,
} from "../roles/fork-drafter.js";
import {
  getPaseoEnvOverride,
  resolveCodingAgentBackend,
  resolveExplorationBackend,
  runCodingAgent,
  runInvestigator,
  type CommandExecutor,
} from "../roles/investigator.js";
import { buildInteractiveEditorialPrompt } from "../roles/prompts.js";
import {
  createToolCallIntentGuard,
  detectDirectDrivenWriting,
  type PiClassifierModelLike,
  type PiGuardContextLike,
  type ToolCallEventLike,
} from "./intent-guard.js";
import {
  buildRecalibrationHandoff,
  parseRecalibrateArgs,
  shouldSuggestRecalibration,
  type RecalibrationMode,
} from "../roles/recalibrator.js";
import {
  consultCoach,
  filterShadowRubricForReviewer,
  observeUserCritique,
} from "../roles/taste-observer.js";
import {
  isShadowRubricPath,
  publishWriterDraft,
  runIndependentDraft,
  runZeroContextWriter,
} from "../roles/writer.js";
import { exploreWording } from "../roles/wording-explorer.js";
import { analyzeProse, listMarkdownFiles, runStaticScan } from "../scanner/static-scanner.js";
import type {
  DocConfig,
  DocSurface,
  EditorialCritiqueFinding,
  LlmClient,
  ProserConfig,
  ProserState,
  ReasoningEffort,
  ReviewerLintWarning,
  ReviewerPillarScores,
  RoleName,
  WriterGap,
  WriterLifecycleMode,
} from "../types.js";
import {
  inferSurface,
  documentBaselineSlug,
  getRepoConfigPath,
  loadConfig,
  removeRepoDocConfig,
  resolveDocEntry,
  resolveCrossFamilyRoleConfig,
  resolveLayeredGuides,
  resolveRoleConfig,
  resolvePlanLintOptions,
  resolveRepoPath,
  isForbiddenDocPath,
  resolveStaticScanOptions,
  slugifyDoc,
  updateRepoDocConfig,
} from "../workspace/config.js";
import {
  validateAndWriteProserGuide,
} from "../workspace/editorial-guides.js";
import { analyzeWorkspaceHygiene, EDITORIAL_GUIDE_PATH } from "../workspace/guide-hygiene.js";
import { ensureProserStateDir, fileExists, getProserStateDir, readTextIfExists, sha256, withDocLock, writeFileAtomic } from "../workspace/fs.js";
import {
  captureManualIdeDiff,
  getWriterSnapshotPath,
  loadShadowRubric,
} from "../workspace/shadow-rubric.js";
import { loadState, saveVerdicts, loadVerdicts } from "../workspace/state.js";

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
  hasConfiguredAuth?: (model: PiModelLike) => boolean;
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
  classify?: NonNullable<PiGuardContextLike["modelRegistry"]>["classify"];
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
      if (message?.role === "toolResult" &&
          (message.toolName === "set_workspace" || message.toolName === "proser_set_workspace") &&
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
    confirm?: (title: string, message: string) => Promise<boolean>;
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
  nativeMutations?: Array<(cwd: string) => PiToolDefinitionLike>;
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

const NATIVE_DISCOVERY_TOOLS = new Set(["read", "edit", "write", "grep", "find", "ls", "bash"]);

const CORE_PROSER_TOOLS = [
  "list_docs",
  "read_doc",
  "doc_diff",
  "set_workspace",
  "read_plan",
  "write_plan",
  "configure_doc",
  "update_guide",
  "audit_guides",
  "exploration_agent",
  "coding_agent",
  "draft_alternatives",
  "explore_wording",
  "select_draft",
  "critique_doc",
  "lint_doc",
  "capture_exemplar",
  "consult_coach",
  "bootstrap_workspace",
];

const PROSER_GUIDANCE_ROOT_FILES = new Set([
  "product.md",
  "taste.md",
  "editorial.md",
  "curator.md",
  "writer.md",
  "review.md",
  "plans.md",
]);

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
    limit: 1000,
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

  const configuredPlans = new Set(Object.values(config.docs).flatMap((entry) => entry.plan ? [entry.plan.replace(/\\/g, "/").replace(/^\.\//, "")] : []));
  for (const rel of discoveredPaths) {
    if (configuredPlans.has(rel) && !byPath.has(rel)) continue;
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
  const slugCounts = new Map<string, number>();
  for (const { slug } of byPath.values()) slugCounts.set(slug, (slugCounts.get(slug) ?? 0) + 1);

  for (const docPath of sortedPaths) {
    const item = byPath.get(docPath)!;
    const absDoc = resolveSafeRepoFile(repoRoot, item.entry.target);
    const planPath = item.entry.plan ?? `.proser/plans/${item.slug}.plan.md`;
    const absPlan = resolveSafeRepoFile(repoRoot, planPath);
    const canonicalTarget = await resolveRepoPath(repoRoot, item.entry.target).catch(() => undefined);
    const slug = canonicalTarget ? documentBaselineSlug(item.slug, canonicalTarget, state.docs) : item.slug;
    const st = state.docs[slug]?.target === canonicalTarget ? state.docs[slug] : undefined;
    const [docContent, planExists] = await Promise.all([
      readTextIfExists(absDoc),
      fileExists(absPlan),
    ]);
    const baseline = st?.lastCompiledHash ?? (canonicalTarget && !state.docs[slug] && slugCounts.get(slug) === 1 && docContent !== null
      ? await readTextIfExists(getWriterSnapshotPath(repoRoot, slug)).then(text => text === null ? undefined : sha256(text))
      : undefined);
    const manualEditSinceLastWrite = Boolean(baseline && docContent !== null && sha256(docContent) !== baseline);

    results.push({
      path: item.entry.target,
      slug,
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

function latestUserText(messages: Message[]): string {
  const message = messages.findLast((item) => item.role === "user");
  return typeof message?.content === "string" ? message.content
    : message?.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n") ?? "";
}

function withCrossFamilyRole(
  config: ProserConfig,
  role: "writer" | "critic" | "lintScanner" | "lintModerator",
  ctx: PiExtensionContextLike,
  avoid: string | string[] | undefined,
  surface: DocSurface,
  preferCrossFamily = false,
): ProserConfig {
  const models = ctx.modelRegistry?.getAvailable?.() ?? [];
  return {
    ...config,
    roles: {
      ...config.roles,
      [role]: resolveCrossFamilyRoleConfig(config, role, avoid,
        ctx.model ? [ctx.model, ...models] : models, surface, preferCrossFamily),
    },
  };
}

function nativeMutationPath(cwd: string, input: string): string {
  const value = input.replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
  if (value.startsWith("file://")) return fileURLToPath(value);
  if (value === "~") return homedir();
  return path.resolve(cwd, value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : value);
}

function approvesExemplar(prompt: string, entry: Exemplar, scope: "repo" | "global", pending: boolean, pendingCount: number): boolean {
  const request = /^(?:yes[, ]+)?(?:please\s+)?(?:save|capture|store|add)\s+([\s\S]+)$/i.exec(prompt.trim());
  if (!request) return false;
  const note = entry.note === undefined ? "" : "\nNote:\n" + entry.note;
  if (note && !request[1].endsWith(note)) return false;
  const instruction = note ? request[1].slice(0, -note.length) : request[1];
  if (!pending) {
    return instruction === ["exemplar to " + scope + " surface " + entry.surface,
      "Before:", entry.before, "After:", entry.after].join("\n");
  }
  const selection = /^(?:(?:the )?(?:pending )?exemplar )?([\w.-]+?)(?:\s+(?:(?:in|to)\s+)?(repo|global))?[.!]?$/i.exec(instruction);
  if (selection?.[1] === entry.id && (selection[2]?.toLowerCase() ?? "repo") === scope) return true;
  const single = /^(?:(?:the|this|that|only)\s+)+(?:pending\s+)?exemplar(?:\s+(?:(?:in|to)\s+)?(repo|global))?[.!]?$/i.exec(instruction);
  return pendingCount === 1 && !!single && (single[1]?.toLowerCase() ?? "repo") === scope;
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
  const defaultPaseoEnabled = options?.enablePaseo ?? getPaseoEnvOverride();

  let repoRootOverride = defaultRepoRoot;
  let focusedDoc = defaultDoc;
  let lastActiveDoc: string | undefined;
  let paseoEnabledOverride = defaultPaseoEnabled;
  let alignmentCoachEnabledOverride: boolean | undefined;
  let displayWhispersOverride: boolean | undefined;
  let pendingRecalibration: { mode: RecalibrationMode; userNote?: string } | null = null;
  let lastRecalibrationSuggestion: string | null = null;
  let sessionSystemPrompt: string | undefined;
  let previousWorkspaceContext: Record<string, string> | undefined;
  let previousGuides: Record<string, string | null> | undefined;
  const workspaceNotices = new Map<string, Set<string>>();
  const surfacedWarnings = new Set<string>();
  let lastWarningScopeKey: string | undefined;
  const clearWorkspaceWarnings = () => {
    for (const key of surfacedWarnings) {
      if (!key.startsWith("guide-hygiene:")) surfacedWarnings.delete(key);
    }
  };
  const getWarningScopeKey = (repoRoot: string, ctx: PiExtensionContextLike): string =>
    `${path.resolve(repoRoot)}:${ctx.sessionManager?.getSessionId?.() ?? ""}`;
  const notifyWarningOnce = (
    ctx: PiExtensionContextLike,
    key: string,
    message: string,
  ): void => {
    if (surfacedWarnings.has(key)) return;
    surfacedWarnings.add(key);
    ctx.ui?.notify?.(message, "warning");
  };
  const checkConfiguredModels = (
    rawConfig: ProserConfig,
    ctx: PiExtensionContextLike,
  ): void => {
    const registry = ctx.modelRegistry;
    if (!registry || (!registry.getAvailable && !registry.find)) return;
    const available = registry.getAvailable?.() ?? [];
    const entries: Array<{
      label: string;
      provider: string;
      model: string;
      isClassifier?: boolean;
    }> = [];
    const addEntry = (
      label: string,
      provider?: string,
      model?: string,
      isClassifier = false,
    ) => {
      const p = provider?.trim();
      const m = model?.trim();
      if (p && m) entries.push({ label, provider: p, model: m, isClassifier });
    };
    addEntry("defaults", rawConfig.defaults.provider, rawConfig.defaults.model);
    for (const [role, roleCfg] of Object.entries(rawConfig.roles)) {
      addEntry(
        `roles.${role}`,
        roleCfg?.provider ?? rawConfig.defaults.provider,
        roleCfg?.model,
      );
    }
    if (rawConfig.intentGuard?.enabled !== false) {
      addEntry(
        "intentGuard",
        rawConfig.intentGuard?.provider ?? rawConfig.defaults.provider,
        rawConfig.intentGuard?.model,
        true,
      );
    }
    const unavailableByModel = new Map<string, { roles: string[]; reason: string }>();
    for (const entry of entries) {
      if (
        entry.isClassifier &&
        registry.findOfType?.("classifier", entry.provider, entry.model)
      ) {
        continue;
      }
      const found = registry.find?.(entry.provider, entry.model);
      let reason: string | undefined;
      if (found && registry.hasConfiguredAuth && !registry.hasConfiguredAuth(found)) {
        reason = "auth not configured";
      } else if (available.length > 0) {
        const inAvailable = available.some(
          (m) => m.provider === entry.provider && m.id === entry.model,
        );
        if (!inAvailable) {
          reason = "unavailable";
        }
      } else if (!registry.getAvailable && !found) {
        reason = "unavailable";
      }
      if (!reason) continue;
      const modelKey = `${entry.provider}/${entry.model}`;
      const existing = unavailableByModel.get(modelKey);
      if (existing) {
        existing.roles.push(entry.label);
      } else {
        unavailableByModel.set(modelKey, { roles: [entry.label], reason });
      }
    }
    if (unavailableByModel.size === 0) return;
    const parts = Array.from(unavailableByModel.entries()).map(
      ([modelKey, info]) => `${info.roles.join(", ")} -> ${modelKey} (${info.reason})`,
    );
    const key = `missing-models:${parts.join("|")}`;
    notifyWarningOnce(
      ctx,
      key,
      `Proser configured model(s) unavailable in model registry: ${parts.join("; ")}.`,
    );
  };
  const noteWorkspaceChange = (repoRoot: string, notice: string) => {
    const notices = workspaceNotices.get(repoRoot) ?? new Set<string>();
    notices.add(notice);
    workspaceNotices.set(repoRoot, notices);
  };
  const resetEditorialContext = () => {
    sessionSystemPrompt = undefined;
    previousWorkspaceContext = undefined;
    previousGuides = undefined;
    lastRecalibrationSuggestion = null;
    editorialPrefix = undefined;
  };


  const extractRecentTurns = (ctx: PiExtensionContextLike, limit = 4, authorOnly = false): string | undefined => {
    const branch = ctx.sessionManager?.getBranch?.() ?? [];
    const lines: string[] = [];
    for (const entry of branch) {
      if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
      const msg = entry.message as { role?: unknown; content?: unknown };
      if (msg.role !== "user" && (authorOnly || msg.role !== "assistant")) continue;
      const text =
        typeof msg.content === "string"
          ? msg.content.trim()
          : Array.isArray(msg.content)
            ? msg.content
                .filter((b): b is { type: "text"; text: string } =>
                  Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"))
                .map((b) => b.text.trim())
                .filter(Boolean)
                .join("\n")
            : "";
      if (text) {
        lines.push(`[${msg.role}]: ${text.slice(0, 6_000)}`);
      }
    }
    return lines.length > 0 ? lines.slice(-limit).join("\n\n") : undefined;
  };

  const loadLatestRunContext = async (
    repoRoot: string,
    targetDoc?: string,
    ctx?: PiExtensionContextLike,
  ): Promise<string | undefined> => {
    if (!targetDoc) return undefined;
    try {
      let runDir: string | undefined;
      if (ctx?.sessionManager) {
        for (const entry of [...(ctx.sessionManager.getBranch?.() ?? [])].reverse()) {
          const message = (entry as { message?: { role?: string; toolName?: string; details?: { target?: unknown; runDir?: unknown } } }).message;
          const details = message?.details;
          if (message?.role !== "toolResult" || message.toolName !== "draft_alternatives" || typeof details?.target !== "string" || typeof details.runDir !== "string") continue;
          if (path.resolve(repoRoot, details.target) !== path.resolve(repoRoot, targetDoc)) continue;
          const runsRoot = await realpath(path.join(getProserStateDir(repoRoot), "runs"));
          const candidate = await realpath(resolveSafeRepoFile(repoRoot, details.runDir)).catch(() => undefined);
          if (candidate?.startsWith(runsRoot + path.sep)) { runDir = candidate; break; }
        }
        if (!runDir) return undefined;
      }
      const runsDir = path.join(getProserStateDir(repoRoot), "runs", slugifyDoc(targetDoc));
      const entries = runDir ? [] : await readdir(runsDir);
      entries.sort();
      const latest = runDir ? path.basename(runDir) : entries[entries.length - 1];
      if (!latest) return undefined;
      const raw = await readTextIfExists(path.join(runDir ?? path.join(runsDir, latest), "review.json"));
      if (!raw) return undefined;
      const parsed = JSON.parse(raw) as {
        timestamp?: string;
        target?: string;
        ranked?: Array<{
          rank: number;
          applied?: boolean;
          angle?: string;
          average?: number | null;
          preferenceSignals?: Array<{ id: string; status: string }>;
        }>;
        pairwise?: {
          winner?: string;
          rationale?: string;
          preferenceAttribution?: Array<{ id: string; favored: string; note?: string }>;
        } | null;
        preFlight?: {
          summary?: string;
          preferenceSignals?: Array<{ id: string; status: string }>;
        } | null;
        selectedOverride?: {
          candidate?: number;
          reason?: string | null;
        };
      };
      const lines: string[] = [
        `Target: ${parsed.target ?? targetDoc} (${parsed.timestamp ?? latest})`,
      ];
      if (Array.isArray(parsed.ranked) && parsed.ranked.length > 0) {
        lines.push(
          "Ranked candidates: " +
            parsed.ranked
              .slice(0, 3)
              .map((c) => `#${c.rank}${c.applied ? " [applied]" : ""} (${c.average ?? "?"}/5, ${c.angle ?? "draft"})`)
              .join("; "),
        );
      }
      if (parsed.pairwise?.rationale) {
        lines.push(`Pairwise rationale: ${parsed.pairwise.rationale}`);
      }
      if (Array.isArray(parsed.pairwise?.preferenceAttribution) && parsed.pairwise.preferenceAttribution.length > 0) {
        lines.push(
          "Preference attribution (pairwise): " +
            parsed.pairwise.preferenceAttribution
              .map((a) => `[${a.id}] favored ${a.favored}${a.note ? ` (${a.note})` : ""}`)
              .join("; "),
        );
      }
      const signals = parsed.preFlight?.preferenceSignals ?? parsed.ranked?.[0]?.preferenceSignals;
      if (Array.isArray(signals) && signals.length > 0) {
        lines.push(
          "Preference signals on Candidate 1: " +
            signals.map((s) => `[${s.id}] ${s.status}`).join("; "),
        );
      }
      if (parsed.selectedOverride?.candidate) {
        lines.push(
          `Candidate override: Author/agent switched to Candidate ${parsed.selectedOverride.candidate}${parsed.selectedOverride.reason ? ` (reason: ${parsed.selectedOverride.reason})` : ""}`,
        );
      }
      return lines.join("\n");
    } catch {
      return undefined;
    }
  };

  const getRepoRoot = (ctx: PiExtensionContextLike): string =>
    path.resolve(repoRootOverride ?? ctx.cwd);

  const loadShadowRubricText = async (repoRoot: string): Promise<string | null> => {
    const md = await readTextIfExists(path.join(getProserStateDir(repoRoot), "shadow-rubric.md"));
    if (md && md.trim()) return md;
    const json = await readTextIfExists(path.join(getProserStateDir(repoRoot), "shadow-rubric.json"));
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
    const codingAgentBackend = resolveCodingAgentBackend(config, paseoEnabledOverride);
    const explorationBackend = resolveExplorationBackend(config, paseoEnabledOverride);
    const paseoEnabled = codingAgentBackend === "paseo" || explorationBackend === "paseo";
    return { repoRoot, rawConfig, config, codingAgentBackend, paseoEnabled };
  };

  const postPublishScan = async (repoRoot: string, entry: DocConfig, config: ProserConfig, llm: LlmClient, draft: string) => {
    let warning: string | undefined;
    if (config.review?.lintPipeline !== false) {
      try {
        const { lint, scan } = await runLintPipelineWithScan({ repoRoot, docConfig: entry, config, llm, draft });
        return { postLint: lint, postScan: scan, lintWarnings: lint.findings, warning };
      } catch (error) {
        warning = `Lint pipeline: ${String(error)}`;
      }
    }
    const postScan = await runStaticScan(repoRoot, entry.target, resolveStaticScanOptions(config), draft);
    return { postLint: undefined, postScan, lintWarnings: [], warning };
  };

  const formatPostLint = (postLint: Awaited<ReturnType<typeof postPublishScan>>["postLint"], warning?: string) => [
    ...(postLint?.findings.length ? ["Lint warnings:", ...postLint.findings.map(w => `- [${w.severity}] "${w.quote}" - ${w.detail} - Suggestion: ${w.suggestion}`)] : []),
    ...(postLint?.warnings ?? []),
    ...(warning ? [warning] : []),
  ];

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
      }
    | {
        ok: false;
        message: string;
        availableDocs: string[];
      }
  > => {
    const { repoRoot, config } = await resolveWorkspace(ctx);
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
    const canonicalTarget = await resolveRepoPath(repoRoot, entry.target);
    const baselineSlug = documentBaselineSlug(slug, canonicalTarget, (await loadState(repoRoot)).docs);
    return { ok: true, repoRoot, config, slug: baselineSlug, entry };
  };

  const formatStatusBar = (paseoEnabled: boolean, resolvedFocus?: string) => {
    const base = resolvedFocus ? `Proser: ${resolvedFocus}` : "Proser (multi-doc)";
    return paseoEnabled ? `${base} (+paseo)` : base;
  };

  const intentGuard = createToolCallIntentGuard();
  const discoveredNativeTools = new Set<string>();
  const syncActiveTools = () => {
    for (const name of pi.getActiveTools()) {
      if (NATIVE_DISCOVERY_TOOLS.has(name)) {
        discoveredNativeTools.add(name);
      }
    }
    pi.setActiveTools([...discoveredNativeTools, ...CORE_PROSER_TOOLS]);
  };

  const getLlm = (ctx: PiExtensionContextLike): LlmClient =>
    options?.llmOverride ?? createPiAwareLlmClient(ctx, fallbackClient);

  const mutationTails = new Map<string, Promise<void>>();
  const reservations = new Map<string, { ready: Promise<void>; release: () => void; reviewing: boolean }>();
  const releaseMutation = (id?: string) => {
    if (!id) return;
    const reservation = reservations.get(id);
    reservations.delete(id);
    reservation?.release();
  };
  const nativeTargets = new Set<string>();
  for (const createTool of options?.nativeMutations ?? []) {
    const definition = createTool(process.cwd());
    nativeTargets.add(definition.name);
    pi.registerTool({
      ...definition,
      async execute(id, params, signal, update, ctx) {
        const reservation = reservations.get(id);
        if (reservation) {
          if (signal) await Promise.race([reservation.ready, aborted(signal, reservation)]);
          else await reservation.ready;
        }
        signal?.throwIfAborted();
        return createTool(ctx.cwd).execute(id, params, signal, update, ctx);
      },
    });
  }

  pi.on("tool_call", async (event: ToolCallEventLike, ctx) => {
    const { repoRoot, config } = await resolveWorkspace(ctx);
    const absolute = (event.toolName === "edit" || event.toolName === "write") && typeof event.input?.path === "string"
      ? nativeMutationPath(ctx.cwd, event.input.path) : undefined;
    const guardedEvent = absolute ? { ...event, input: { ...event.input, path: absolute } } : event;
    const decision = await intentGuard.evaluate(guardedEvent, config, ctx, { repoRoot, focusedDoc });
    const id = event.toolCallId;
    if (decision) {
      releaseMutation(id);
      return decision;
    }
    if (!id || !nativeTargets.has(event.toolName) || !absolute) return;
    const requested = path.relative(repoRoot, absolute);
    const target = await resolveRepoPath(repoRoot, requested).catch(() => undefined);
    if (!target) return;
    const key = path.join(await realpath(repoRoot), target);
    const ready = mutationTails.get(key) ?? Promise.resolve();
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    const tail = ready.then(() => promise);
    mutationTails.set(key, tail);
    reservations.set(id, { ready, release: resolve, reviewing: false });
    void tail.then(() => {
      if (mutationTails.get(key) === tail) mutationTails.delete(key);
    });
  });

  pi.on("tool_execution_end", (event: { toolCallId?: string }) => {
    if (event.toolCallId && !reservations.get(event.toolCallId)?.reviewing) releaseMutation(event.toolCallId);
  });

  pi.on("tool_result", async (event, ctx) => {
    const reservation = reservations.get(event.toolCallId);
    if (reservation) reservation.reviewing = true;
    try {
      if (event.isError || (event.toolName !== "edit" && event.toolName !== "write") || typeof event.input?.path !== "string") return;
      const { repoRoot, config: workspaceConfig } = await resolveWorkspace(ctx);
      const absolute = nativeMutationPath(ctx.cwd, event.input.path);
      const requested = path.relative(repoRoot, absolute).split(path.sep).join("/");
      if (!/\.mdx?$/i.test(requested) || requested.startsWith(".proser/")) return;
      const relative = await resolveRepoPath(repoRoot, requested).catch(() => undefined);
      if (!relative || relative.startsWith(".proser/") || isForbiddenDocPath(relative) || !/\.mdx?$/i.test(relative)) return;
      const plans = await Promise.all(Object.values(workspaceConfig.docs).flatMap(doc =>
        doc.plan ? [resolveRepoPath(repoRoot, doc.plan).catch(() => undefined)] : []));
      if (plans.includes(relative)) return;
      const { slug, entry } = resolveDocEntry(workspaceConfig, relative);
      lastActiveDoc = relative;
      const append = (text: string) => text ? { content: [...event.content, { type: "text", text }] } : undefined;
      try {
        const config = (["critic", "lintScanner", "lintModerator"] as const).reduce((current, role) => {
          try { return withCrossFamilyRole(current, role, ctx, ctx.model?.provider ?? workspaceConfig.defaults.provider, entry.surface, true); }
          catch { return current; }
        }, workspaceConfig);
        const result = await reviewAndFixDocument({
          repoRoot, slug, docConfig: { ...entry, target: relative }, config, llm: getLlm(ctx),
          patch: event.toolName === "edit" && typeof event.details?.patch === "string" ? event.details.patch : undefined,
          userPrompt: currentUserTurn || latestUserTurn,
        });
        const warning = result.warnings.find(message => /^(?:Review rule compilation|Lint scanner|Lint moderation|Fixer unavailable):/.test(message));
        if (warning) notifyWarningOnce(ctx, "review:" + warning, warning);
        return append(formatReviewAndFix(result));
      } catch (error) {
        return append("Post-write review unavailable: " + String(error));
      }
    } finally {
      releaseMutation(event.toolCallId);
    }
  });

  const restoreBranch = async (_event: unknown, ctx: PiExtensionContextLike) => {
    resetEditorialContext();
    workspaceNotices.clear();
    lastActiveDoc = undefined;
    latestUserTurn = "";
    currentUserTurn = "";
    const saved = readWorkspaceSession(ctx.sessionManager?.getBranch() ?? []);
    repoRootOverride = saved.repoRoot ?? defaultRepoRoot;
    focusedDoc = saved.focusedDoc === null ? undefined : saved.focusedDoc ?? defaultDoc;
    paseoEnabledOverride = saved.paseoEnabled === null ? undefined : saved.paseoEnabled ?? defaultPaseoEnabled;
    pendingRecalibration = null;
    const warningScopeKey = getWarningScopeKey(getRepoRoot(ctx), ctx);
    if (warningScopeKey !== lastWarningScopeKey) {
      clearWorkspaceWarnings();
      lastWarningScopeKey = warningScopeKey;
    }
    const { rawConfig, config, paseoEnabled } = await resolveWorkspace(ctx);
    checkConfiguredModels(rawConfig, ctx);
    syncActiveTools();
    const resolvedFocus = focusedDoc ? resolveDocEntry(config, focusedDoc).entry.target : undefined;
    ctx.ui?.setStatus?.("proser", formatStatusBar(paseoEnabled, resolvedFocus));
  };
  pi.on("session_start", restoreBranch);
  pi.on("session_tree", restoreBranch);
  pi.on("session_compact", resetEditorialContext);

  pi.on("session_before_compact", async (event: PiSessionBeforeCompactEventLike, ctx) => {
    const pending = pendingRecalibration;
    pendingRecalibration = null;

    const mode: RecalibrationMode = pending?.mode ?? "neutral";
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
      const summaryLabel = result.mode === "diagnostic"
        ? `Editorial recalibration (${result.mode}, ~${result.estimatedTokens} tokens)`
        : `Editorial compaction summary (~${result.estimatedTokens} tokens)`;
      ctx.ui?.notify?.(
        `${summaryLabel} saved to ${savedLabel}`,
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
      const failLabel = mode === "diagnostic" ? "Editorial recalibration" : "Editorial compaction";
      ctx.ui?.notify?.(
        `${failLabel} failed (${message}); compaction cancelled.`,
        "error",
      );
      return { cancel: true };
    }
  });

  let editorialPrefix: { context: Context; model: PiModelLike; sessionId?: string } | undefined;
  let latestUserTurn = "";
  let currentUserTurn = "";
  pi.on("context_with_system", (event: { messages: Array<{ role: string; content?: unknown; timestamp?: number }> }, ctx) => {
    const messages = event.messages;
    latestUserTurn = latestUserText(messages as Message[]);
    editorialPrefix = undefined;
    const systemPrompt = ctx.getSystemPrompt?.();
    if (!ctx.model || !systemPrompt || messages.some(
      (message) => !["system", "user", "assistant", "toolResult", "custom"].includes(message.role),
    )) return;

    // Pi projects the forced Editorial prompt after the context event, retaining the tool declarations.
    // Convert Pi `custom` messages (such as Alignment Coach whispers) to `user` messages to match Pi's convertToLlm.
    const system = getCurrentSystemMessage(messages as Message[]);
    const head: Message = { role: "system", content: systemPrompt, timestamp: system?.timestamp ?? 0,
      ...(system?.toolsAdded ? { toolsAdded: system.toolsAdded } : {}) };
    const normalized: Message[] = [];
    for (const message of messages) {
      if (message.role === "system") continue;
      if (message.role === "custom") {
        normalized.push({
          role: "user",
          content: typeof message.content === "string"
            ? message.content
            : structuredClone(message.content),
          timestamp: typeof message.timestamp === "number" ? message.timestamp : 0,
        } as Message);
      } else {
        normalized.push(structuredClone(message) as Message);
      }
    }
    editorialPrefix = {
      context: { messages: [head, ...normalized] },
      model: ctx.model,
      sessionId: ctx.sessionManager?.getSessionId?.(),
    };
  });

  function getFork(ctx: PiExtensionContextLike, signal?: AbortSignal) {
    const prefix = editorialPrefix;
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
    editorialPrefix = undefined;
    latestUserTurn = "";
    currentUserTurn =
      typeof event?.prompt === "string" && event.prompt.trim()
        ? event.prompt.trim()
        : "";
    const { repoRoot, config, codingAgentBackend } = await resolveWorkspace(ctx);
    syncActiveTools();

    const focusedResolved = focusedDoc ? resolveDocEntry(config, focusedDoc) : undefined;
    const guides = await resolveLayeredGuides(
      repoRoot,
      config,
      focusedResolved?.entry.surface ?? "guide",
    );
    const systemPrompt = sessionSystemPrompt ??= buildInteractiveEditorialPrompt({
      productGuide: guides.product,
      tasteGuide: guides.taste,
      planGuide: guides.plan,
      editorialGuide: guides.editorial,
    });
    const state = await loadState(repoRoot);
    const docs = await discoverWorkspaceDocs(repoRoot, config, state);

    const userPrompt =
      typeof event?.prompt === "string" && event.prompt.trim()
        ? event.prompt
        : undefined;
    const coachEnabled =
      alignmentCoachEnabledOverride ?? (config.alignmentCoach?.enabled !== false);
    const displayWhispers =
      displayWhispersOverride ?? (config.alignmentCoach?.displayWhispers !== false);
    const whispers: string[] = [];
    const hygiene = await analyzeWorkspaceHygiene(repoRoot, config).catch(() => undefined);
    const warnings = hygiene?.findings.filter(finding => finding.severity === "warning") ?? [];
    const priority = warnings.filter(({ code }) =>
      code === "orientation-checklist-accretion" || code === "cross-guide-slogan-duplication",
    );
    if (priority.length || warnings.length >= 2) {
      const top = [...priority, ...warnings.filter(finding => !priority.includes(finding))].slice(0, 2);
      const fingerprint = sha256(JSON.stringify(top));
      const hygieneKey = `guide-hygiene:${getWarningScopeKey(repoRoot, ctx)}:${fingerprint}`;
      if (!surfacedWarnings.has(hygieneKey)) {
        notifyWarningOnce(ctx, hygieneKey, `Guide hygiene found ${top.map(finding => finding.code.replace(/-/g, " ")).join(" and ")}. Run /proser-doctor to inspect.`);
        whispers.push([
          "Guide hygiene found issues. Offer audit_guides or /proser-doctor at a natural pause.",
          ...top.map(finding => finding.message),
        ].join("\n"));
      }
    }

    const appendCoachLog = async (record: Record<string, unknown>): Promise<void> => {
      try {
        const stateDir = await ensureProserStateDir(repoRoot);
        await appendFile(
          path.join(stateDir, "coach-log.jsonl"),
          `${JSON.stringify({ timestamp: new Date().toISOString(), ...record })}\n`,
          "utf8",
        );
      } catch {
        // Best-effort observability log; never block a turn.
      }
    };

    const reviewNotes: string[] = [];
    const pendingReviews = await listPendingHumanReviews(repoRoot).catch((error: unknown) => {
      ctx.ui?.notify?.(`Could not load draft comparisons: ${error instanceof Error ? error.message : String(error)}`, "warning");
      return [];
    });
    for (const review of pendingReviews) {
      const reviewNote = async (record: typeof review) => [
        record.target + (record.section ? ` / ${record.section}` : ""),
        record.appliedToDoc
          ? "The legacy review applied its pick to disk."
          : "Saved from blind comparison (no files modified on disk). Act on this verdict, shared feedback, and annotations via native edit/write or explicit select_draft.",
        ...await Promise.all(pendingReviewRounds(record).map(async ({ round, index }) => {
          const drafts = Object.fromEntries(await Promise.all(Object.entries(round.blindMapping).map(async ([letter, candidate]) => [letter, await readHumanReviewCandidate(repoRoot, record.runDir, candidate)])));
          return `Round ${index + 1}\n${describeReviewRound(round, drafts)}`;
        })),
      ].join("\n\n");
      let note = await reviewNote(review);
      try {
        const ingested = await markHumanReviewIngested(repoRoot, review.runDir, async (current) => {
          note = await reviewNote(current);
          const { entry } = resolveDocEntry(config, current.target);
          for (const { round } of pendingReviewRounds(current)) {
            if (round.winner !== "A" && round.winner !== "B" && round.winner !== "C") continue;
            const winner = Object.entries(round.blindMapping).find(([letter]) => letter === round.winner)?.[1];
            if (!winner) continue;
            const after = await readHumanReviewCandidate(repoRoot, current.runDir, winner);
            if (!after) continue;
            for (const candidate of Object.values(round.blindMapping)) {
              if (candidate.rank === winner.rank) continue;
              const before = await readHumanReviewCandidate(repoRoot, current.runDir, candidate);
              if (before) await queueExemplars(repoRoot, extractExemplarPairs(before, after, entry.surface, current.target, "accepted_compare"));
            }
          }
        });
        if (ingested) reviewNotes.push(note);
      } catch (error) {
        reviewNotes.push(note);
        ctx.ui?.notify?.(`Could not ingest the comparison for ${review.target}: ${error instanceof Error ? error.message : String(error)}`, "warning");
      }
    }

    if (coachEnabled) {
      const recentTurns = extractRecentTurns(ctx);
      const runCoachSafely = async <T>(fn: () => Promise<T>, label: string): Promise<T | undefined> => {
        try {
          return await fn();
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          notifyWarningOnce(
            ctx,
            `coach:${label}:${message}`,
            `Proser ${label} failed: ${message}`,
          );
          return undefined;
        }
      };

      if (userPrompt) {
        const lastActiveResolved = !focusedResolved && lastActiveDoc
          ? resolveDocEntry(config, lastActiveDoc)
          : undefined;
        const observedResolved = focusedResolved ?? lastActiveResolved;
        const observedTarget = observedResolved?.entry.target;
        const observedSurface = observedResolved?.entry.surface ?? "guide";
        const observedPlanRel = observedResolved
          ? observedResolved.entry.plan ?? `.proser/plans/${observedResolved.slug}.plan.md`
          : undefined;
        const [priorDraftExcerpt, brief, latestRunContext] = await Promise.all([
          observedTarget
            ? readTextIfExists(path.resolve(repoRoot, observedTarget)).then((t) => t ?? undefined)
            : Promise.resolve(undefined),
          observedPlanRel
            ? readTextIfExists(path.resolve(repoRoot, observedPlanRel)).then((t) => t ?? undefined)
            : Promise.resolve(undefined),
          loadLatestRunContext(repoRoot, observedTarget, ctx),
        ]);
        const res = await runCoachSafely(
          () =>
            observeUserCritique({
              repoRoot,
              userMessage: userPrompt,
              priorDraftExcerpt,
              brief,
              recentTurns,
              latestRunContext,
              surface: observedSurface,
              docPath: observedTarget,
              config,
              llm: getLlm(ctx),
              ctx,
            }),
          "alignment coach (user critique)",
        );
        if (res) {
          await appendCoachLog({
            trigger: "user_critique",
            doc: observedTarget ?? null,
            surface: observedSurface,
            userMessageExcerpt: userPrompt.slice(0, 300),
            skipped: res.skipped,
            classification: res.classification,
            whisper: res.whisper ?? null,
          });
        }
        if (res?.whisper) whispers.push(res.whisper);
      }

    }

    for (const doc of docs.filter(doc => doc.manualEditSinceLastWrite)) {
      try {
        await withDocLock(repoRoot, doc.slug, async () => {
          const target = await resolveRepoPath(repoRoot, doc.path);
          const safe = path.join(repoRoot, target);
          const before = await readTextIfExists(getWriterSnapshotPath(repoRoot, doc.slug));
          const after = await readTextIfExists(safe);
          if (after === null || before === after) return;
          const diff = await captureManualIdeDiff(repoRoot, doc.slug, target);
          if (!diff || await readTextIfExists(safe) !== after) return;
          if (before !== null) await queueExemplars(repoRoot, extractExemplarPairs(before, after, doc.surface, target, "human_edit"));
          const scan = await runStaticScan(repoRoot, target, resolveStaticScanOptions(config), after);
          await saveDocumentBaseline(repoRoot, doc.slug, target, after, scan);
        });
      } catch (error) {
        notifyWarningOnce(ctx, "exemplar:" + String(error), "Could not capture manual edits: " + String(error));
      }
    }

    const pending = await readPendingExemplars(repoRoot).catch(() => []);
    if (pending.length) whispers.push([
      "Offer to save a relevant human revision or comparison pick with capture_exemplar at a natural pause.",
      ...pending.slice(-5).map(entry => "- " + entry.id + " (" + (entry.doc ?? entry.surface) + ") " +
        JSON.stringify(entry.before.slice(0, 80)) + " -> " + JSON.stringify(entry.after.slice(0, 80))),
    ].join("\n"));
    const activeDoc = focusedResolved ?? (lastActiveDoc ? resolveDocEntry(config, lastActiveDoc) : undefined);
    const docText = activeDoc ? await resolveRepoPath(repoRoot, activeDoc.entry.target)
      .then(target => readTextIfExists(path.join(repoRoot, target))).catch(() => null) : null;
    const exemplarContext = await retrieveExemplars(repoRoot, activeDoc?.entry.surface ?? "guide",
      [currentUserTurn, activeDoc?.entry.target, docText?.slice(0, 24_000)].join("\n"), config.exemplars?.maxRetrieved).catch(() => "");

    const [hasConfig, hasProduct] = await Promise.all([
      fileExists(getRepoConfigPath(repoRoot)),
      fileExists(path.join(repoRoot, ".proser", "PRODUCT.md")),
    ]);
    const availableModels = getAvailablePiModelIds(ctx);
    const missing = [!hasConfig && ".proser/config.json", !hasProduct && ".proser/PRODUCT.md"].filter(Boolean);
    const workspaceContext = {
      workspace: [
        `workspaceRoot: ${repoRoot}`,
        ...(repoRoot !== path.resolve(ctx.cwd) ? [
          `Native Pi tools run from ${ctx.cwd}. Pass absolute paths under ${repoRoot} to native file tools, and run shell commands from that directory.`,
        ] : []),
      ].join("\n"),
      focusedDoc: `focusedDoc: ${focusedResolved?.entry.target ?? "none (workspace-wide)"}`,
      focusedSurface: focusedResolved ? `focusedSurface: ${focusedResolved.entry.surface}` : "",
      focusedPlanPath: focusedResolved
        ? `focusedPlanPath: ${focusedResolved.entry.plan ?? `.proser/plans/${focusedResolved.slug}.plan.md`}`
        : "",
      model: `activeSessionModel: ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "configured via .proser/config.json"}`,
      availableModels: `availablePiModels: ${availableModels.slice(0, 20).join(", ") || "none reported"}${availableModels.length > 20 ? `, ... (+${availableModels.length - 20} more)` : ""}`,
      delegation: `codingAgentBackend: ${codingAgentBackend}`,
      setup: missing.length
        ? `Workspace setup is incomplete (${missing.join(", ")} missing). Offer to discover docs and generate guides with bootstrap_workspace or /proser-init.`
        : "",
      docs: docs.length === 0 ? "workspaceDocs: none discovered yet" : [
        `workspaceDocs (${docs.length} total):`,
        ...docs.slice(0, 25).map((doc) => `- ${doc.path} (surface=${doc.surface})`),
        ...(docs.length > 25 ? [`- ... (${docs.length - 25} more; call list_docs to inspect)`] : []),
      ].join("\n"),
    };
    const contextLines = Object.entries(workspaceContext).flatMap(([key, value]) => {
      const previous = previousWorkspaceContext?.[key];
      if (value === previous) return [];
      if (!value && previous) {
        if (key === "setup") return ["Workspace setup is complete."];
        return [`${key}: none`];
      }
      return value ? [value] : [];
    });

    const usage = ctx.getContextUsage?.();
    const recalibrationSuggestion = shouldSuggestRecalibration({
      contextTokens: usage?.tokens,
      contextWindow: usage?.contextWindow,
      contextPercent: usage?.percent,
    });
    if (recalibrationSuggestion && recalibrationSuggestion !== lastRecalibrationSuggestion) {
      ctx.ui?.notify?.(recalibrationSuggestion, "info");
    }
    lastRecalibrationSuggestion = recalibrationSuggestion;

    const guideSnapshot = {
      "PRODUCT.md": guides.product, "TASTE.md": guides.taste,
      "PLANS.md": guides.plan, "EDITORIAL.md": guides.editorial,
    };
    const notices = workspaceNotices.get(repoRoot) ?? new Set<string>();
    workspaceNotices.delete(repoRoot);
    if (previousGuides) {
      for (const [file, content] of Object.entries(guideSnapshot)) {
        if (content !== previousGuides[file]) {
          notices.add(`Editorial guide changed: ${file}. Check the current guide before relying on the session snapshot.`);
        }
      }
    }
    previousGuides = guideSnapshot;
    previousWorkspaceContext = workspaceContext;
    contextLines.push(...notices);
    return {
      systemPrompt,
      ...(contextLines.length > 0 || whispers.length > 0 || reviewNotes.length > 0 || exemplarContext
        ? {
            message: {
              customType: "editorial_alignment",
              content: [
                ...(contextLines.length ? [`## Workspace & focus context\n${contextLines.join("\n")}`] : []),
                ...(exemplarContext ? ["## Author-approved before/after exemplars\n" + exemplarContext] : []),
                ...(reviewNotes.length ? [`## Human draft review\n${reviewNotes.join("\n\n")}`] : []),
                ...(whispers.length ? [`## Alignment note\n${whispers.join("\n\n")}`] : []),
              ].join("\n\n"),
              display: reviewNotes.length > 0 || (whispers.length > 0 && displayWhispers),
              details: { source: "alignment_coach" },
            },
          }
        : {}),
    };
  });

  pi.registerTool({
    name: "list_docs",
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
    name: "read_doc",
    label: "Read Document",
    description:
      "Read any markdown documentation file in the repository (target doc or peer doc). Pass `doc` explicitly when working across multiple documents or when no focus doc is pinned.",
    parameters: {
      type: "object",
      properties: {
        numbered: { type: "boolean", description: "Show block coordinates for assembly and scoped drafting." },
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
      lastActiveDoc = target.entry.target;
      const content =
        (await readTextIfExists(path.resolve(target.repoRoot, target.entry.target))) ??
        `(target document does not exist yet: ${target.entry.target})`;
      return {
        content: [{ type: "text", text: params.numbered === true ? formatNumberedMarkdown(content) : content }],
        details: { target: target.entry.target, surface: target.entry.surface },
      };
    },
  });

  pi.registerTool({
    name: "doc_diff",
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
                text: `doc_diff only diffs markdown files (.md/.mdx), not "${relTarget}". Use exploration_agent or native read/bash to inspect source code changes.`,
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
    name: "set_workspace",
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
      lastActiveDoc = undefined;
      lastWarningScopeKey = getWarningScopeKey(resolved, ctx);
      clearWorkspaceWarnings();
      persistWorkspace(ctx);
      const { rawConfig, config, paseoEnabled } = await resolveWorkspace(ctx);
      checkConfiguredModels(rawConfig, ctx);
      syncActiveTools();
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
    name: "configure_doc",
    label: "Configure Document",
    description: "Bind a document to an existing editorial brief, configure its metadata, or remove a document entry from .proser/config.json.",
    parameters: {
      type: "object",
      properties: {
        doc: { type: "string", description: "Document path or slug; optional when focused." },
        plan: { type: "string", description: "Repo-relative editorial brief path." },
        surface: { type: "string" },
        exemplar: { type: "string" },
        peer_docs: { type: "array", items: { type: "string" } },
        remove: { type: "boolean", description: "Remove this document entry from .proser/config.json." },
      },
    },
    async execute(_id, params, _sig, _upd, ctx) {
      try {
        if (params.remove === true) {
          const keyOrPath =
            typeof params.doc === "string" && params.doc.trim() ? params.doc.trim() : focusedDoc;
          if (!keyOrPath) {
            return {
              content: [{ type: "text", text: "Pass `doc` (path or slug) to remove a document from .proser/config.json." }],
              details: { ok: false, error: "missing_doc" },
            };
          }
          const result = await removeRepoDocConfig(getRepoRoot(ctx), keyOrPath);
          return {
            content: [{
              type: "text",
              text: result.removed
                ? `.proser/config.json updated: removed "${result.slug}".`
                : `No configured entry matched "${keyOrPath}" in .proser/config.json.`,
            }],
            details: { ok: true, slug: result.slug, removed: result.removed },
          };
        }
        const target = await resolveTargetDoc(ctx, typeof params.doc === "string" ? params.doc : undefined);
        if (!target.ok) return { content: [{ type: "text", text: target.message }], details: { ok: false, error: "missing_doc" } };
        lastActiveDoc = target.entry.target;
        const patch: Partial<DocConfig> = {
          target: target.entry.target,
          ...(typeof params.plan === "string" ? { plan: params.plan } : {}),
          ...(typeof params.surface === "string" ? { surface: params.surface } : {}),
          ...(typeof params.exemplar === "string" ? { exemplar: params.exemplar } : {}),
          ...(Array.isArray(params.peer_docs) ? { peerDocs: params.peer_docs as string[] } : {}),
        };
        const result = await updateRepoDocConfig(target.repoRoot, target.slug, patch);
        return { content: [{ type: "text", text: `.proser/config.json updated: ${JSON.stringify({ slug: result.slug, ...result.entry })}` }], details: { ok: true, slug: result.slug, ...result.entry } };
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], details: { ok: false } };
      }
    },
  });

  pi.registerTool({
    name: "read_plan",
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
      lastActiveDoc = target.entry.target;
      const planRel = target.entry.plan ?? `.proser/plans/${target.slug}.plan.md`;
      const content =
        (await readTextIfExists(path.resolve(target.repoRoot, planRel))) ??
        `(no editorial brief written yet at ${planRel})`;
      return { content: [{ type: "text", text: content }], details: { planPath: planRel } };
    },
  });

  pi.registerTool({
    name: "write_plan",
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
      lastActiveDoc = target.entry.target;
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
    name: "audit_guides",
    label: "Audit Editorial Guides",
    description: "Inspect repository guide hygiene and optionally propose changes for the author's approval.",
    parameters: {
      type: "object",
      properties: {
        llm: { type: "boolean", description: "Set false to run deterministic checks only." },
        provider: { type: "string" },
        model: { type: "string" },
        reasoning: { type: "string", enum: [...VALID_REASONING_EFFORTS] },
      },
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, config } = await resolveWorkspace(ctx);
      const includeLlmAudit = params.llm !== false;
      const result = await runGuideDoctor({
        repoRoot,
        config: applyPerCallRoleOverride(config, ["tasteObserver"], params, ctx),
        includeLlmAudit,
        llm: includeLlmAudit ? getLlm(ctx) : undefined,
      });
      const text = [
        formatGuideDoctorReport(result),
        ...result.proposals.map(({ file, content }) => `Proposed replacement for ${file}\n\n${content}`),
      ].join("\n\n");
      return { content: [{ type: "text", text }], details: { ...result } };
    },
  });

  pi.registerTool({
    name: "update_guide",
    label: "Update Editorial Guide",
    description: "Replace a repository editorial guide under .proser with the complete markdown content.",
    parameters: {
      type: "object",
      properties: {
        file: {
          type: "string",
          description: "PRODUCT.md, TASTE.md, WRITER.md, REVIEW.md, EDITORIAL.md, PLANS.md, or surfaces/<name>.md.",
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
      if (writeResult.changed) noteWorkspaceChange(repoRoot, `Editorial guide changed: ${file}. Check the current guide before relying on the session snapshot.`);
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
    name: "exploration_agent",
    label: "Explore Codebase",
    description:
      "Run a read-only exploration agent across source files, configs, and docs for open-ended codebase research, architecture tracing, or checking multiple related details in one pass. Returns grounded Markdown findings.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Open-ended exploration brief or set of related questions about the repository." },
        doc: { type: "string", description: "Optional doc slug or repo-relative path to associate with the findings." },
      },
      required: ["prompt"],
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, config } = await resolveWorkspace(ctx);
      const explicitDoc = typeof params.doc === "string" ? params.doc.trim() : undefined;
      const docArg = explicitDoc || focusedDoc;
      const resolved = docArg ? resolveDocEntry(config, docArg) : undefined;
      const question = String(params.prompt ?? params.question ?? "").trim();
      if (!question) throw new Error("exploration_agent requires a non-empty prompt.");
      const scan = await runStaticScan(repoRoot, resolved?.entry.target ?? "", resolveStaticScanOptions(config));
      const card = await runInvestigator({
        repoRoot,
        docSlug: resolved?.slug ?? "workspace",
        question,
        config,
        scan,
        llm: getLlm(ctx),
        exec: options?.execOverride,
        paseoOverride: paseoEnabledOverride,
      });
      return {
        content: [{ type: "text", text: card.answer }],
        details: { factCard: card },
      };
    },
  });

  pi.registerTool({
    name: "coding_agent",
    label: "Coding Agent",
    description:
      "Delegate engineering tasks (code changes, builds, tests, snippet verification, git/PR work, or other repo tasks) to a regular coding agent with full repository tools and skills. Use native edit and write for documentation prose.",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "Engineering task or brief for the coding agent (code edits, builds, tests, snippet checks, git/PR ops, etc.)." },
        read_only: { type: "boolean", description: "Restrict the coding agent to read-only tools for this run." },
        doc: { type: "string", description: "Optional doc slug or repo-relative path for context." },
        provider: { type: "string", description: "Optional coding model provider override." },
        model: { type: "string", description: "Optional coding model override." },
        thinking: { type: "string", description: "Optional thinking/reasoning level override." },
      },
      required: ["task"],
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, config, codingAgentBackend } = await resolveWorkspace(ctx);
      const task = String(params.task ?? "").trim();
      if (!task) throw new Error("coding_agent requires a non-empty task.");
      const docArg = (typeof params.doc === "string" ? params.doc.trim() : undefined) || focusedDoc;
      const resolved = docArg ? resolveDocEntry(config, docArg) : undefined;
      const access = params.read_only === true ? "read_only" : "write";
      const override = (key: "provider" | "model" | "thinking") =>
        typeof params[key] === "string" ? params[key].trim() : "";
      const provider = override("provider");
      const model = override("model");
      const thinking = override("thinking");
      try {
        const { rawOutput } = await runCodingAgent({
          repoRoot, config, access, backend: codingAgentBackend,
          prompt: resolved ? `${task}\n\nRelated document: ${resolved.entry.target}` : task,
          modelOverride: { ...(provider && { provider }), ...(model && { model }), ...(thinking && { thinking }) },
          exec: options?.execOverride,
        });
        return {
          content: [{ type: "text", text: rawOutput }],
          details: { docSlug: resolved?.slug ?? "workspace", access, backend: codingAgentBackend },
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          details: { error: "coding_agent_failed", backend: codingAgentBackend },
        };
      }
    },
  });

  pi.registerTool({
    name: "draft_alternatives",
    label: "Draft Alternatives",
    description:
      "Generate multiple distinct draft options from the agreed editorial direction, score and rank them on a 1-5 rubric against a cold reader, and save the ranked options for inspection or explicit selection.",
    parameters: {
      type: "object",
      properties: {
        doc: {
          type: "string",
          description: "Repo-relative markdown path or doc slug to write (required unless a focus doc is pinned).",
        },
        direction: {
          type: "string",
          description: "Editorial intent, framing, and structural direction for the draft.",
        },
        span: { type: "string", description: "Exact unique passage to vary." },
        block: { type: "string", description: "Block ID or range, such as 2.1..2.2." },
        angles: { type: "array", items: { type: "string" }, description: "Distinct exploratory framing angles." },
        section: {
          type: "string",
          description: "Optional H2/H3 heading or '__lead__' for the opening. Omit to draft the full document.",
        },
        background: {
          type: "string",
          description: "Verified background facts or code snippets beyond the editorial brief.",
        },
        peer_docs: {
          type: "array",
          items: { type: "string" },
          description: "Optional repo-relative peer doc paths to include in context.",
        },
        explore: {
          type: "boolean",
          description: "Set true to explore a wider set of contrasting angles (up to 5 options) before ranking.",
        },
        provider: {
          type: "string",
          description: "Optional LLM provider override for this draft pass.",
        },
        model: {
          type: "string",
          description:
            "Optional model override for this draft pass (model ID or provider/model from availablePiModels).",
        },
        reasoning: {
          type: "string",
          enum: ["none", "low", "medium", "high"],
          description: "Optional reasoning effort override for this draft pass.",
        },
      },
      required: ["direction"],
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
      lastActiveDoc = entry.target;
      return withDocLock(repoRoot, slug, async () => {
        const baseConfig = applyPerCallRoleOverride(target.config, ["writer"], params, ctx);
        const config = withCrossFamilyRole(baseConfig, "writer", ctx, ctx.model?.provider, entry.surface);
        const rawSection =
          typeof params.section === "string" && params.section.trim()
            ? params.section.trim()
            : typeof params.target_section === "string" && params.target_section.trim()
              ? params.target_section.trim()
              : undefined;
        const section = rawSection;
        const direction = String(params.direction ?? params.steer_prompt ?? "").trim();
        const explore = params.explore === true;
        const span = typeof params.span === "string" ? params.span : undefined;
        const block = typeof params.block === "string" ? params.block : undefined;
        const angles = Array.isArray(params.angles) ? params.angles.map(String) : [];
        const peerDocs = Array.isArray(params.peer_docs) ? params.peer_docs.map(String) : undefined;
        const llm = getLlm(ctx);

        const absolutePath = path.resolve(repoRoot, entry.target);
        if (await isShadowRubricPath(repoRoot, absolutePath)) {
          throw new Error("Select a document outside the Shadow Rubric.");
        }
        const beforeOnDisk = await readTextIfExists(absolutePath);
        const before = beforeOnDisk ?? "";
        const parsedDocument = section ? parseMarkdownSections(before) : undefined;
        const localContext = section && isLeadSection(section) ? parsedDocument?.preamble
          : parsedDocument?.sections.find(part => part.normalizedHeading === normalizeHeading(section ?? ""))?.content
          ?? before.slice(0, 24_000);
        const exemplarContext = await retrieveExemplars(repoRoot, entry.surface,
          [direction, section, span, block, localContext, currentUserTurn, entry.target].filter(Boolean).join("\n"), config.exemplars?.maxRetrieved);
        const background = [typeof params.background === "string" ? params.background : "",
          exemplarContext ? "Author-approved before/after exemplars:\n" + exemplarContext : ""].filter(Boolean).join("\n") || undefined;

        if (block !== undefined) {
          try {
            if (section || span !== undefined) throw new Error("Provide either section, span, or block.");
            extractBlockContext(before, block);
          } catch (error) {
            return { content: [{ type: "text", text: String(error) }], details: { error: "invalid_block" } };
          }
        }
        if (span !== undefined) {
          const context = extractSpanContext(before, span);
          if (section || !context.found) {
            const message = section ? "Provide either section or span." : context.matchCount === 0
              ? "Target span was not found in the document."
              : "Target span matched multiple locations; include adjacent lines to make it unique.";
            return { content: [{ type: "text", text: message }], details: { error: "invalid_span" } };
          }
        }
        if (section && !isLeadSection(section) && !extractSectionContext(before, section).found) {
          return {
            content: [{ type: "text", text: `Section "${section}" was not found in ${entry.target}.` }],
            details: { error: "missing_section", section },
          };
        }

        const state = (await loadState(repoRoot)).docs[slug];
        const classify = createDraftClassifier(ctx, signal);
        const fork = getFork(ctx, signal);
        const allowResearchTools = config.writer?.allowResearchTools !== false;
        const writerModelLabel = config.roles.writer?.model
          ? `${config.roles.writer.provider ?? ""}/${config.roles.writer.model}`.replace(/^\//, "")
          : null;
        const forkModelLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null;

        const directDriven = direction
          ? await detectDirectDrivenWriting(direction, config, ctx)
          : false;

        type CandidateSource = "proposed_faithful" | "history_iterative" | "cold_blind" | "cold_iterative" | "adversarial_challenger";
        interface DraftCandidate {
          source: CandidateSource;
          angle: string;
          after: string;
          passage: string;
          model: string | null;
          isProposedFaithful?: boolean;
          average?: number;
          pillars?: ReviewerPillarScores;
          summary?: string;
          findings?: EditorialCritiqueFinding[];
          lintWarnings?: ReviewerLintWarning[];
          preferenceSignals?: Array<{ id: string; status: "met" | "violated" }>;
          eliminated?: boolean;
        }

        const effectiveLifecycle: WriterLifecycleMode = section ? "fresh_section" : "fresh_doc";
        const exploratory = explore || (!section && !span && !block && (state?.writerTurnCount ?? 0) === 0);
        const planContent = entry.plan ? await readTextIfExists(path.resolve(repoRoot, entry.plan)) : null;
        const generationTasks: Array<{ label: string; run: () => Promise<{ candidates: DraftCandidate[]; gaps: WriterGap[] }> }> = [];

        if (directDriven) {
          generationTasks.push({
            label: "proposed_faithful",
            run: async () => {
              if (fork) {
                const parsed = await runForkDrafter({
                  config,
                  ...fork,
                  repoRoot,
                  docConfig: entry,
                  direction,
                  background,
                  targetSection: section, targetSpan: span, targetBlock: block,
                  mode: "faithful",
                });
                if (parsed.status === "needs_info") {
                  return { candidates: [], gaps: parsed.gaps };
                }
                return {
                  candidates: [{
                    source: "proposed_faithful",
                    angle: "Requested wording applied faithfully",
                    after: assembleForkDraft(before, parsed.markdown, section, span, block),
                    passage: parsed.markdown,
                    model: forkModelLabel,
                    isProposedFaithful: true,
                  }],
                  gaps: parsed.gaps,
                };
              }
              const faithful = await runZeroContextWriter({
                repoRoot,
                docSlug: slug,
                docConfig: entry,
                config,
                llm,
                peerDocs,
                allowResearchTools,
                exec: options?.execOverride,
                lifecycle: effectiveLifecycle,
                anchored: true,
                targetSection: section, targetSpan: span, targetBlock: block,
                steerPrompt: `Apply the requested wording below faithfully with minimal surrounding integration; keep the proposed phrasing intact rather than rewriting it.\n\n${direction}`,
                background,
                dryRun: true,
              });
              if (faithful.status === "needs_info") {
                return { candidates: [], gaps: faithful.gaps };
              }
              return {
                candidates: [{
                  source: "proposed_faithful",
                  angle: "Requested wording applied faithfully",
                  after: faithful.after,
                  passage: faithful.passage ?? faithful.after,
                  model: writerModelLabel,
                  isProposedFaithful: true,
                }],
                gaps: faithful.gaps,
              };
            },
          });
        }

        if (fork && !directDriven) {
          generationTasks.push({
            label: "history_iterative",
            run: async () => {
              const parsed = await runForkDrafter({
                config,
                ...fork,
                repoRoot,
                docConfig: entry,
                direction,
                background,
                targetSection: section, targetSpan: span, targetBlock: block,
                mode: "default",
              });
              if (parsed.status === "needs_info") {
                return { candidates: [], gaps: parsed.gaps };
              }
              return {
                candidates: [{
                  source: "history_iterative",
                  angle: "Primary revision",
                  after: assembleForkDraft(before, parsed.markdown, section, span, block),
                  passage: parsed.markdown,
                  model: forkModelLabel,
                }],
                gaps: parsed.gaps,
              };
            },
          });
        }

        const addWriter = (source: CandidateSource, angle: string, blind: boolean, guidance: string, adversarial = false) => {
          generationTasks.push({
            label: source,
            run: async () => {
              const result = await runIndependentDraft({
                repoRoot, docSlug: slug, docConfig: entry, config, llm,
                blindToCurrentDoc: blind, targetSection: section, targetSpan: span, targetBlock: block,
                direction: guidance, background, peerDocs, allowResearchTools, adversarial,
                exec: options?.execOverride,
              });
              return { candidates: result.options.map((option) => ({
                source, angle, after: option.after, passage: option.passage,
                model: writerModelLabel,
              })), gaps: result.gaps };
            },
          });
        };
        if (!fork && !directDriven) addWriter("cold_iterative", "Convergent synthesizer", false, direction);
        if (before.trim()) addWriter("adversarial_challenger", "Fresh-context adversarial challenger", false, direction, true);
        const passDirection = directDriven ? undefined : direction;
        if (exploratory) {
          const count = angles.length || 2;
          for (let index = 0; index < count; index++) {
            const angle = angles[index] || ["Lead with reader payoff", "Lead with concrete mechanism"][index % 2];
            const guidance = passDirection
              ? `${passDirection}\n\nAssigned framing angle: ${angle}`
              : `Reader goal and assigned framing: ${angle}`;
            addWriter("cold_blind", angle, true, guidance);
          }
          if (explore) {
            const unscriptedGuidance = passDirection
              ? `${passDirection}\n\nChoose an independent framing from the editorial direction, facts, and invariants.`
              : "Choose an independent framing from the reader goal, facts and invariants.";
            addWriter("cold_blind", "Unscripted angle", true, unscriptedGuidance);
          }
        }

        const settled = await Promise.allSettled(generationTasks.map((task) => task.run()));
        signal?.throwIfAborted();

        const rawCandidates: DraftCandidate[] = [];
        const collectedGaps: WriterGap[] = [];
        const generationErrors: Array<{ label: string; error: string }> = [];

        settled.forEach((outcome, idx) => {
          const label = generationTasks[idx]!.label;
          if (outcome.status === "fulfilled") {
            rawCandidates.push(...outcome.value.candidates);
            collectedGaps.push(...outcome.value.gaps);
          } else {
            const msg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
            generationErrors.push({ label, error: msg });
          }
        });

        const workspace = await describeWorkspace(repoRoot);
        if (rawCandidates.length === 0) {
          if (collectedGaps.length > 0) {
            return {
              content: [
                {
                  type: "text",
                  text: `${workspace}\nWriter needs more information to draft alternatives for ${absolutePath}:\n${JSON.stringify(collectedGaps, null, 2)}`,
                },
              ],
              details: { status: "needs_info", absolutePath, gaps: collectedGaps },
            };
          }
          if (generationErrors.length > 0) {
            throw new Error(
              `All candidate drafts failed. ${generationErrors.map((e) => `${e.label}: ${e.error}`).join(" | ")}`,
            );
          }
          throw new Error("No candidate drafts were produced.");
        }

        // Deduplicate exact text matches
        const normalizeText = (s: string) => s.trim().replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n");
        const seenTexts = new Set<string>();
        const candidates: DraftCandidate[] = [];
        for (const cand of rawCandidates) {
          const key = normalizeText(cand.after);
          if (!key || seenTexts.has(key)) continue;
          seenTexts.add(key);
          candidates.push(cand);
        }

        let collapsed = false;
        if (candidates.length === 2 && await draftsCollapsed(candidates[0]!.after, candidates[1]!.after, classify)) {
          collapsed = true;
          candidates.splice(1, 1);
        }

        const scanOptions = resolveStaticScanOptions(config);
        const reviewerConfig = withCrossFamilyRole(
          config,
          "critic",
          ctx,
          [
            ...(fork ? [fork.provider] : []),
            ...(config.roles.writer?.provider ? [config.roles.writer.provider] : []),
          ],
          entry.surface,
        );
        const reviewerModelLabel = reviewerConfig.roles.critic?.model
          ? `${reviewerConfig.roles.critic.provider ?? ""}/${reviewerConfig.roles.critic.model}`.replace(/^\//, "")
          : null;
        const shadowRubric = await renderShadowRubricForReviewer(repoRoot);
        const reviewInputs = {
          repoRoot,
          docConfig: entry,
          config: reviewerConfig,
          llm,
          shadowRubric,
          ...(passDirection ? { direction: passDirection } : {}),
          ...(explore ? { plan: extractPlanInvariants(planContent) } : {}),
        };
        const triage = (draft: string) =>
          classifyDraftSlop(draft, config.review?.classifierTriage ? classify : undefined);
        const computeAvg = (p: ReviewerPillarScores) =>
          Number(((p.altitude + p.voice_anti_slop + p.grounding + p.concision) / 4).toFixed(1));

        let ranked: DraftCandidate[] = [...candidates];
        let eliminated: DraftCandidate[] = [];
        let pairwiseRecord: Record<string, unknown> | null = null;
        let preFlightRecord: Record<string, unknown> | null = null;
        let pairwiseRationale: string | undefined;
        let closeCall = false;
        let repairFindings: EditorialCritiqueFinding[] = [];

        const scoreSingleCandidate = async (cand: DraftCandidate) => {
          const telemetry = analyzeProse(cand.after, scanOptions);
          const slopTriage = await triage(cand.after);
          const review = await runEditorialCritic({
            ...reviewInputs,
            draft: cand.after,
            telemetry,
            slopTriage,
          });
          cand.pillars = review.pillars;
          cand.average = computeAvg(review.pillars);
          cand.summary = review.summary;
          cand.findings = review.findings;
          if (review.lintWarnings?.length) {
            cand.lintWarnings = review.lintWarnings;
          }
          if (review.preferenceSignals?.length) {
            cand.preferenceSignals = review.preferenceSignals;
          }
          return review;
        };

        const mergeLintWarnings = (
          primary?: readonly ReviewerLintWarning[],
          secondary?: readonly ReviewerLintWarning[],
          limit = 5,
        ): ReviewerLintWarning[] | undefined => {
          const combined = [...(primary ?? []), ...(secondary ?? [])];
          if (combined.length === 0) return undefined;
          const seen = new Set<string>();
          const deduped: ReviewerLintWarning[] = [];
          for (const warning of combined) {
            const key = normalizeForQuoteMatch(warning.quote);
            if (!key || seen.has(key)) continue;
            seen.add(key);
            deduped.push(warning);
            if (deduped.length >= limit) break;
          }
          return deduped.length > 0 ? deduped : undefined;
        };

        if (ranked.length >= 3) {
          // Stage 1: Independent 1-5 scoring in parallel across all candidates
          await Promise.all(ranked.map((cand) => scoreSingleCandidate(cand)));
          ranked.sort((x, y) => (y.average ?? 0) - (x.average ?? 0));

          // Eliminate weak candidates (< 3.0) while keeping at least 2 finalists and never dropping the requested-wording baseline
          const survivors: DraftCandidate[] = [];
          for (const cand of ranked) {
            if (survivors.length < 2 || (cand.average ?? 0) >= 3.0 || cand.isProposedFaithful) {
              survivors.push(cand);
            } else {
              cand.eliminated = true;
              eliminated.push(cand);
            }
          }
          ranked = survivors;

          // Stage 2: Blind position-swapped pairwise tie-break on top 2 finalists
          const topA = ranked[0]!;
          const topB = ranked[1]!;
          const [slopA, slopB] = await Promise.all([triage(topA.after), triage(topB.after)]);
          const review = await runPairwiseReviewer({
            ...reviewInputs,
            draftA: topA.after,
            draftB: topB.after,
            slopTriageA: slopA,
            slopTriageB: slopB,
            telemetryA: analyzeProse(topA.after, scanOptions),
            telemetryB: analyzeProse(topB.after, scanOptions),
          });
          topA.pillars = review.scoresA;
          topA.average = review.averageA;
          topB.pillars = review.scoresB;
          topB.average = review.averageB;
          if (review.winner === "B" || (review.winner === "tie" && topB.source === "history_iterative" && topA.source === "adversarial_challenger")) {
            ranked = [topB, topA, ...ranked.slice(2)];
          }
          ranked[0]!.lintWarnings = mergeLintWarnings(review.lintWarnings, ranked[0]!.lintWarnings);
          closeCall = review.winner === "tie" || !review.positionSwappedAgreement;
          pairwiseRationale = review.rationale;
          repairFindings = review.remainingDefects;
          pairwiseRecord = {
            winner: review.winner,
            positionSwappedAgreement: review.positionSwappedAgreement,
            selectedAverage: ranked[0]!.average,
            runnerUpAverage: ranked[1]!.average,
            selectedScores: ranked[0]!.pillars,
            runnerUpScores: ranked[1]!.pillars,
            rationale: review.rationale,
            remainingDefects: review.remainingDefects,
            ...(review.lintWarnings?.length ? { lintWarnings: review.lintWarnings } : {}),
            ...(review.preferenceAttribution?.length
              ? {
                  preferenceAttribution: review.preferenceAttribution.map((item) => ({
                    id: item.id,
                    favored:
                      item.favored === "neither"
                        ? "neither"
                        : (review.winner === "B"
                            ? item.favored === "B" ? "Candidate 1" : "Candidate 2"
                            : item.favored === "A" ? "Candidate 1" : "Candidate 2"),
                    ...(item.note ? { note: item.note } : {}),
                  })),
                }
              : {}),
            reviewerModel: reviewerModelLabel,
          };
        } else if (ranked.length === 2) {
          const candA = ranked[0]!;
          const candB = ranked[1]!;
          const [slopA, slopB] = await Promise.all([triage(candA.after), triage(candB.after)]);
          const review = await runPairwiseReviewer({
            ...reviewInputs,
            draftA: candA.after,
            draftB: candB.after,
            slopTriageA: slopA,
            slopTriageB: slopB,
            telemetryA: analyzeProse(candA.after, scanOptions),
            telemetryB: analyzeProse(candB.after, scanOptions),
          });
          candA.pillars = review.scoresA;
          candA.average = review.averageA;
          candB.pillars = review.scoresB;
          candB.average = review.averageB;
          // Preserve the iterative draft on a tie with the adversarial challenger.
          const aSelected = review.winner === "A" || (review.winner === "tie" && candA.source === "history_iterative" && candB.source === "adversarial_challenger");
          ranked = aSelected ? [candA, candB] : [candB, candA];
          if (review.lintWarnings?.length) {
            ranked[0]!.lintWarnings = mergeLintWarnings(review.lintWarnings, ranked[0]!.lintWarnings);
          }
          closeCall = review.winner === "tie" || !review.positionSwappedAgreement;
          pairwiseRationale = review.rationale;
          repairFindings = review.remainingDefects;
          pairwiseRecord = {
            winner: review.winner,
            positionSwappedAgreement: review.positionSwappedAgreement,
            selectedAverage: ranked[0]!.average,
            runnerUpAverage: ranked[1]!.average,
            selectedScores: ranked[0]!.pillars,
            runnerUpScores: ranked[1]!.pillars,
            rationale: review.rationale,
            remainingDefects: review.remainingDefects,
            ...(review.lintWarnings?.length ? { lintWarnings: review.lintWarnings } : {}),
            ...(review.preferenceAttribution?.length
              ? {
                  preferenceAttribution: review.preferenceAttribution.map((item) => ({
                    id: item.id,
                    favored:
                      item.favored === "neither"
                        ? "neither"
                        : (aSelected
                            ? item.favored === "A" ? "Candidate 1" : "Candidate 2"
                            : item.favored === "B" ? "Candidate 1" : "Candidate 2"),
                    ...(item.note ? { note: item.note } : {}),
                  })),
                }
              : {}),
            reviewerModel: reviewerModelLabel,
          };
        } else {
          const only = ranked[0]!;
          const review = await scoreSingleCandidate(only);
          preFlightRecord = {
            status: review.status,
            average: only.average,
            pillars: review.pillars,
            summary: review.summary,
            findings: review.findings,
            ...(review.lintWarnings?.length ? { lintWarnings: review.lintWarnings } : {}),
            ...(review.preferenceSignals?.length ? { preferenceSignals: review.preferenceSignals } : {}),
            reviewerModel: reviewerModelLabel,
          };
          if (review.status === "critique") {
            repairFindings = review.findings;
          }
        }

        // Determine which candidate gets applied to disk:
        // In direct-driven mode, apply the faithful proposed-wording baseline by default without mutating it via auto-repair,
        // while keeping the blind ranking intact so higher-scoring challengers stand out clearly.
        let repairApplied = false;
        let preRepairMarkdown: string | undefined;
        let repairAppliedFindings: EditorialCritiqueFinding[] = [];
        const faithfulIdx = directDriven ? ranked.findIndex((cand) => cand.isProposedFaithful) : -1;
        const recommendedIndex = faithfulIdx >= 0 ? faithfulIdx : 0;
        const recommendedRank = recommendedIndex + 1;
        const recommendedDraft = ranked[recommendedIndex]!;

        const passageNorm = section || span || block ? recommendedDraft.passage.replace(/\s+/g, " ") : undefined;
        const actionableFindings = recommendedDraft.isProposedFaithful
          ? []
          : repairFindings
              .filter(({ quote }) => !(section || span || block) || (quote && passageNorm?.includes(quote.replace(/\s+/g, " "))))
              .slice(0, 2);
        if (actionableFindings.length > 0 && (config.review?.maxRepairPasses ?? 1) > 0 && (preFlightRecord?.status === "critique" || config.review?.autoRepair === true || (config.review?.maxRepairPasses ?? 0) > 0)) {
          const repaired = await runZeroContextWriter({
            repoRoot,
            docSlug: slug,
            docConfig: entry,
            config,
            llm,
            peerDocs,
            allowResearchTools,
            exec: options?.execOverride,
            lifecycle: effectiveLifecycle,
            targetSection: section, targetSpan: span ? recommendedDraft.passage : undefined, targetBlock: block,
            draftBase: recommendedDraft.after,
            dryRun: true,
            background,
            steerPrompt: actionableFindings
              .map(({ quote, detail, suggestion }) => [quote, detail, suggestion].filter(Boolean).join("\n"))
              .join("\n\n"),
          });
          if (repaired.status === "ok") {
            preRepairMarkdown = recommendedDraft.after;
            recommendedDraft.after = repaired.after;
            recommendedDraft.passage = repaired.passage ?? repaired.after;
            repairApplied = true;
            repairAppliedFindings = actionableFindings;
          }
        }

        signal?.throwIfAborted();
        if ((await readTextIfExists(absolutePath)) !== beforeOnDisk) {
          throw new Error(`Document changed while drafting: ${absolutePath}`);
        }

        const { postLint, postScan, warning: postLintWarning } = await postPublishScan(repoRoot, entry, config, llm, recommendedDraft.after);

        // Persist blind ranked candidate files + provenance-complete review.json
        let runDirRel: string;
        {
          const runsParent = path.join(await ensureProserStateDir(repoRoot), "runs", slugifyDoc(entry.target));
          await mkdir(runsParent, { recursive: true });
          const stamp = new Date().toISOString().replace(/[:.]/g, "-");
          const runAbs = await mkdtemp(path.join(runsParent, `${stamp}-`));
          runDirRel = path.relative(repoRoot, runAbs).split(path.sep).join("/");
          const writes: Array<Promise<void>> = [];

          ranked.forEach((cand, idx) => {
            const filename = `candidate-${idx + 1}.md`;
            writes.push(writeFileAtomic(path.join(runAbs, filename), cand.after));
          });
          if (repairApplied && preRepairMarkdown !== undefined) {
            writes.push(writeFileAtomic(path.join(runAbs, "candidate-1-pre-repair.md"), preRepairMarkdown));
          }

          const reviewPayload = {
            timestamp: new Date().toISOString(),
            target: entry.target,
            section: section ?? null,
            span: span ?? null,
            block: block ?? null,
            explore,
            directDriven,
            recommendedCandidate: recommendedRank,
            collapsed,
            candidateCount: candidates.length,
            ranked: ranked.map((cand, idx) => ({
              rank: idx + 1,
              recommended: idx === recommendedIndex,
              proposedFaithful: Boolean(cand.isProposedFaithful),
              file: `candidate-${idx + 1}.md`,
              source: cand.source,
              model: cand.model,
              angle: cand.angle,
              average: cand.average ?? null,
              pillars: cand.pillars ?? null,
              summary: cand.summary ?? null,
              ...(cand.preferenceSignals?.length ? { preferenceSignals: cand.preferenceSignals } : {}),
              wordCount: analyzeProse(cand.after, scanOptions).wordCount,
            })),
            eliminated: eliminated.map((cand) => ({
              source: cand.source,
              model: cand.model,
              angle: cand.angle,
              average: cand.average ?? null,
              pillars: cand.pillars ?? null,
              summary: cand.summary ?? null,
              ...(cand.preferenceSignals?.length ? { preferenceSignals: cand.preferenceSignals } : {}),
              wordCount: analyzeProse(cand.after, scanOptions).wordCount,
            })),
            generationErrors,
            pairwise: pairwiseRecord,
            preFlight: preFlightRecord,
            repair: {
              applied: repairApplied,
              preRepairFile: repairApplied ? "candidate-1-pre-repair.md" : null,
              findingsApplied: repairAppliedFindings,
            },
            ...(postLint ? { postLint } : {}),
            postScan: {
              lintIssues: postScan.lintIssues,
            },
          };
          await Promise.all(writes);
          await writeFileAtomic(path.join(runAbs, "review.json"), `${JSON.stringify(reviewPayload, null, 2)}\n`);
        }

        // Format blind inline previews for the top N (up to 3) ranked candidates
        const MAX_INLINE_CANDIDATES = 3;
        const MAX_PREVIEW_CHARS = 24_000;
        const formatPreview = (text: string, relFile: string) => {
          const trimmed = text.trim();
          if (trimmed.length <= MAX_PREVIEW_CHARS) return trimmed;
          return `${trimmed.slice(0, MAX_PREVIEW_CHARS).trimEnd()}\n... [truncated - read ${relFile} for full text]`;
        };
        const formatPillars = (p?: ReviewerPillarScores) =>
          p
            ? `altitude ${p.altitude} | voice ${p.voice_anti_slop} | grounding ${p.grounding} | concision ${p.concision}`
            : "unscored";

        const compared = ranked.slice(0, MAX_INLINE_CANDIDATES);
        const distinctAngles = new Set(compared.map((candidate) => candidate.angle?.trim().toLowerCase()).filter(Boolean));
        const [firstAverage, secondAverage] = compared.map(({ average }) => average);
        const closeScores = firstAverage !== undefined && secondAverage !== undefined &&
          Math.abs(firstAverage - secondAverage) <= 0.35;
        const substantive = compared.length >= 2 && (closeCall || closeScores || distinctAngles.size >= 2 ||
          compared.some(({ passage }) => passage.length > 1_500 || passage.trimEnd().split(/\r?\n/).length > 30));
        const compareCommand = substantive
          ? `${COMPARE_HEADER_COPY.title}${runDirRel ? ` ${runDirRel}` : ""}`
          : undefined;

        const headerLines = [`${workspace} Generated ${ranked.length} candidate(s) for ${absolutePath}. Choose wording with native edit/write or explicitly apply a candidate with select_draft.`];
        if (compareCommand) headerLines.push(`Offer the author a blind comparison alongside the angle tradeoffs. Run \`${compareCommand}\`.`);
        if (ranked.length >= 2 && pairwiseRationale) {
          headerLines.push(
            `Comparison: Candidate 1 (${(ranked[0]!.average ?? 0).toFixed(1)}/5) vs Candidate 2 (${(ranked[1]!.average ?? 0).toFixed(1)}/5)${closeCall ? " [close call]" : ""}.`,
            `Rationale: ${pairwiseRationale}`,
          );
        } else if (ranked[0]!.summary) {
          headerLines.push(
            `Review: ${(ranked[0]!.average ?? 0).toFixed(1)}/5 (${formatPillars(ranked[0]!.pillars)})`,
            `Summary: ${ranked[0]!.summary}`,
          );
        }
        if (recommendedDraft.isProposedFaithful && recommendedDraft.findings?.length) {
          headerLines.push(
            `Review notes on requested wording: ${recommendedDraft.findings.slice(0, 2).map((f) => f.detail).join("; ")}`,
          );
        }
        if (repairApplied) {
          headerLines.push(
            `Repairs applied to Candidate ${recommendedRank}: ${repairAppliedFindings.length} (${repairAppliedFindings.map((f) => f.detail).join("; ")})`,
          );
        }
        const appliedFindingsSet = new Set(repairAppliedFindings);
        const unresolvedDefects = repairFindings.filter((f) => !appliedFindingsSet.has(f));
        const unresolvedQuoteKeys = new Set(
          unresolvedDefects
            .map((f) => f.quote?.trim().replace(/\s+/g, " ").toLowerCase())
            .filter((q): q is string => Boolean(q)),
        );
        const droppedQuoteKeys = new Set((postLint?.dropped ?? []).map(d => normalizeForQuoteMatch(d.quote)));
        const reviewerWarnings = (recommendedDraft.lintWarnings ?? []).filter((warning) => {
          const quoteKey = warning.quote.trim().replace(/\s+/g, " ").toLowerCase();
          if (unresolvedQuoteKeys.has(quoteKey) || droppedQuoteKeys.has(normalizeForQuoteMatch(warning.quote))) return false;
          return isQuoteGroundedInDoc(warning.quote, recommendedDraft.after);
        });
        const survivingLintWarnings = mergeLintWarnings(postLint?.findings, reviewerWarnings, Infinity) ?? [];
        if (postLint?.warnings.length) headerLines.push(...postLint.warnings);
        if (postLintWarning) headerLines.push(postLintWarning);
        if (generationErrors.length > 0) {
          const fallbackNote =
            candidates.length === 1 && generationTasks.length > 1
              ? " (fell back to 1 candidate)"
              : "";
          headerLines.push(
            `Warnings / skipped:${fallbackNote}`,
            ...generationErrors.map((e) => `- Candidate generation failed: ${e.error}`),
          );
          const errorSummary = generationErrors.map((e) => `${e.label}: ${e.error}`).join("; ");
          ctx.ui?.notify?.(
            `draft_alternatives: ${generationErrors.length} candidate(s) failed${fallbackNote}: ${errorSummary}`,
            "warning",
          );
        }
        if (unresolvedDefects.length > 0) {
          headerLines.push(
            "Remaining review notes on recommended draft:",
            ...unresolvedDefects.slice(0, 3).map((f) => {
              const parts = [
                f.section ? `[${f.section}]` : "",
                f.quote ? `"${f.quote}"` : "",
                f.detail,
                f.suggestion ? `Suggestion: ${f.suggestion}` : "",
              ].filter(Boolean);
              return `- ${parts.join(" - ")}`;
            }),
          );
        }
        if (survivingLintWarnings.length > 0) {
          headerLines.push(
            postLint?.findings.length ? "Lint warnings:" : "Reviewer lint warnings:",
            ...survivingLintWarnings.map((w) => {
              const tag = w.rule && w.section
                ? `[${w.rule} | ${w.section}]`
                : w.rule
                  ? `[${w.rule}]`
                  : w.section
                    ? `[${w.section}]`
                    : "";
              const parts = [
                tag,
                w.severity ? `[${w.severity}]` : "",
                `"${w.quote}"`,
                w.detail,
                `Suggestion: ${w.suggestion}`,
              ].filter(Boolean);
              return `- ${parts.join(" - ")}`;
            }),
          );
        }
        headerLines.push(
          postScan.lintIssues.length > 0
            ? `Static scan: ${postScan.lintIssues.length} issue(s).`
            : "Static scan: 0 issues.",
        );
        if (runDirRel) {
          headerLines.push(
            `Run directory: ${runDirRel} (use select_draft to switch to another candidate)`,
          );
        }

        const shownIndexes: number[] = [];
        for (let i = 0; i < Math.min(MAX_INLINE_CANDIDATES, ranked.length); i++) {
          shownIndexes.push(i);
        }
        if (!shownIndexes.includes(recommendedIndex)) {
          shownIndexes.push(recommendedIndex);
        }
        const candidateBlocks = shownIndexes.map((idx) => {
          const cand = ranked[idx]!;
          const rank = idx + 1;
          const relFile = runDirRel ? `${runDirRel}/candidate-${rank}.md` : `candidate-${rank}.md`;
          const previewSource = section || span || block ? formatNumberedExcerpt(cand.after, before) : formatNumberedMarkdown(cand.after);
          const scoreLabel = cand.average !== undefined ? `${cand.average.toFixed(1)}/5` : "unscored";
          const tags = [
            ...(idx === recommendedIndex ? ["[recommended]"] : []),
            ...(cand.isProposedFaithful ? ["[requested wording]"] : []),
          ].join(" ");
          return [
            `#### Candidate ${rank}${tags ? ` ${tags}` : ""} - ${scoreLabel} (${formatPillars(cand.pillars)})`,
            `Angle: ${cand.angle}`,
            `File: ${relFile}`,
            formatPreview(previewSource, relFile),
          ].join("\n");
        });

        const summary = [
          ...headerLines,
          "",
          "### Top ranked candidates",
          "",
          candidateBlocks.join("\n\n"),
        ].join("\n");

        return {
          content: [{ type: "text", text: summary }],
          details: {
            status: "ok",
            target: entry.target,
            absolutePath,
            directDriven,
            recommendedCandidate: recommendedRank,
            candidates: shownIndexes.map((idx) => {
              const cand = ranked[idx]!;
              return {
                rank: idx + 1,
                recommended: idx === recommendedIndex,
                proposedFaithful: Boolean(cand.isProposedFaithful),
                angle: cand.angle,
                average: cand.average ?? null,
                pillars: cand.pillars ?? null,
                file: runDirRel ? `${runDirRel}/candidate-${idx + 1}.md` : null,
              };
            }),
            closeCall,
            ...(compareCommand ? { compareCommand } : {}),
            ...(pairwiseRationale ? { rationale: pairwiseRationale } : {}),
            remainingDefects: unresolvedDefects,
            generationErrors,
            ...(survivingLintWarnings.length > 0 ? { lintWarnings: survivingLintWarnings } : {}),
              ...(postLint ? { postLint } : {}),
            lintIssues: postScan.lintIssues,
            gaps: collectedGaps,
            ...(runDirRel ? { runDir: runDirRel } : {}),
          },
        };
      });
    },
  });

  pi.registerTool({
    name: "select_draft",
    label: "Select Draft Candidate",
    description:
      "Apply another ranked candidate from a previous draft_alternatives run (for example Candidate 2 or 3) to the target document.",
    parameters: {
      type: "object",
      properties: {
        doc: {
          type: "string",
          description: "Repo-relative markdown path or doc slug (required unless a focus doc is pinned).",
        },
        run_dir: {
          type: "string",
          description: "Repo-relative run directory returned by draft_alternatives (e.g. .proser/state/runs/readme/...).",
        },
        candidate: {
          type: "integer",
          minimum: 1,
          description: "1-based candidate rank to apply (e.g. 2 for candidate-2.md).",
        },
        reason: {
          type: "string",
          description: "Optional brief note explaining why this candidate was preferred over Candidate 1.",
        },
      },
      required: ["run_dir", "candidate"],
    },
    async execute(_id, params, _signal, _upd, ctx) {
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
      const { repoRoot, slug, entry, config } = target;
      lastActiveDoc = entry.target;
      const runDirArg = String(params.run_dir ?? "").trim();
      const candidateNum = Number(params.candidate);
      const reason = typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : undefined;

      if (!runDirArg || !Number.isInteger(candidateNum) || candidateNum < 1) {
        return {
          content: [{ type: "text", text: "Provide a valid run_dir and positive integer candidate number." }],
          details: { error: "invalid_arguments" },
        };
      }

      const runsRoot = path.resolve(getProserStateDir(repoRoot), "runs");
      const runAbs = path.resolve(repoRoot, runDirArg);
      const relToRuns = path.relative(runsRoot, runAbs);
      if (relToRuns.split(path.sep).length !== 2 || relToRuns.startsWith(`..${path.sep}`) || path.isAbsolute(relToRuns)) {
        return {
          content: [{ type: "text", text: "run_dir must identify a run under .proser/state/runs/<slug>/<run-id>." }],
          details: { error: "invalid_run_dir" },
        };
      }

      const candidateFile = path.join(runAbs, `candidate-${candidateNum}.md`);
      const realRunsRoot = await realpath(runsRoot).catch(() => runsRoot);
      const realCandidate = await realpath(candidateFile).catch(() => null);
      if (!realCandidate || !realCandidate.startsWith(`${realRunsRoot}${path.sep}`)) {
        return {
          content: [{ type: "text", text: `Candidate ${candidateNum} was not found in ${runDirArg}.` }],
          details: { error: "missing_candidate" },
        };
      }

      const markdown = await readTextIfExists(realCandidate);
      if (markdown === null) {
        return {
          content: [{ type: "text", text: `Candidate ${candidateNum} could not be read from ${runDirArg}.` }],
          details: { error: "missing_candidate" },
        };
      }

      return withDocLock(repoRoot, slug, async () => {
        const canonicalTarget = await resolveRepoPath(repoRoot, entry.target);
        const workspaceState = await loadState(repoRoot);
        const baselineSlug = documentBaselineSlug(slug, canonicalTarget, workspaceState.docs);
        const state = workspaceState.docs[baselineSlug];
        const planContent = entry.plan
          ? await readTextIfExists(path.resolve(repoRoot, entry.plan))
          : null;
        await publishWriterDraft({
          repoRoot,
          docSlug: baselineSlug,
          docConfig: entry,
          markdown,
          turnCount: state?.writerTurnCount ?? 1,
          consecutiveTonalRevisions: 0,
          planContent,
        });

        const { postLint, postScan, lintWarnings, warning } = await postPublishScan(repoRoot, entry, config, getLlm(ctx), markdown);
        await saveDocumentBaseline(repoRoot, baselineSlug, canonicalTarget, markdown, postScan);

        // Record override in review.json + coach-log.jsonl
        const reviewPath = path.join(runAbs, "review.json");
        try {
          const existingRaw = await readTextIfExists(reviewPath);
          if (existingRaw) {
            const parsed = JSON.parse(existingRaw) as Record<string, unknown>;
            if (!parsed.target || parsed.target === entry.target) {
              parsed.postLint = postLint;
              parsed.postScan = { lintIssues: postScan.lintIssues };
              parsed.selectedOverride = {
                candidate: candidateNum,
                reason: reason ?? null,
                timestamp: new Date().toISOString(),
              };
              await writeFileAtomic(reviewPath, `${JSON.stringify(parsed, null, 2)}\n`);
            }
          }
        } catch {
          // Best-effort metadata update
        }

        try {
          const stateDir = await ensureProserStateDir(repoRoot);
          await appendFile(
            path.join(stateDir, "coach-log.jsonl"),
            `${JSON.stringify({
              timestamp: new Date().toISOString(),
              trigger: "candidate_selection",
              doc: entry.target,
              surface: entry.surface,
              runDir: path.relative(repoRoot, runAbs).split(path.sep).join("/"),
              selectedCandidate: candidateNum,
              reason: reason ?? null,
            })}\n`,
            "utf8",
          );
        } catch {
          // Best-effort log
        }

        const workspace = await describeWorkspace(repoRoot);
        const absolutePath = path.resolve(repoRoot, entry.target);
        return {
          content: [
            {
              type: "text",
              text: [
                `${workspace} Applied Candidate ${candidateNum} from ${runDirArg} to ${absolutePath}.`,
                ...(reason ? [`Reason: ${reason}`] : []),
                ...formatPostLint(postLint, warning),
                postScan.lintIssues.length > 0
                  ? `Static scan: ${postScan.lintIssues.length} issue(s).`
                  : "Static scan: 0 issues.",
              ].join("\n"),
            },
          ],
          details: {
            status: "ok",
            target: entry.target,
            absolutePath,
            selectedCandidate: candidateNum,
            postLint, lintWarnings,
            runDir: path.relative(repoRoot, runAbs).split(path.sep).join("/"),
            lintIssues: postScan.lintIssues,
          },
        };
      });
    },
  });

  pi.registerTool({
    name: "consult_coach",
    label: "Consult Coach",
    description:
      "Ask the fresh-eyes editorial Coach (blind to source code) for a second opinion on reader altitude, unexamined assumptions, framing tradeoffs, overcorrection risk, or close candidate picks.",
    parameters: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "The specific editorial question or tradeoff you want a fresh-eyes opinion on.",
        },
        proposedPlan: {
          type: "string",
          description: "Optional proposed structure, takeaways, or angle to sanity-check before editing.",
        },
        candidateSummaries: {
          type: "array",
          items: { type: "string" },
          description: "Optional short summaries of candidate angles when weighing a close draft choice.",
        },
        docPath: {
          type: "string",
          description: "Optional repo-relative document path (defaults to the focused document).",
        },
        surface: {
          type: "string",
          description: "Optional document surface (e.g. readme, guide, quickstart).",
        },
      },
      required: ["question"],
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot, config } = await resolveWorkspace(ctx);
      const advice = await consultCoach({
        repoRoot, config, llm: getLlm(ctx),
        question: typeof params.question === "string" ? params.question : "",
        proposedPlan: typeof params.proposedPlan === "string" ? params.proposedPlan : undefined,
        candidateSummaries: Array.isArray(params.candidateSummaries)
          ? params.candidateSummaries.filter((value): value is string => typeof value === "string")
          : undefined,
        docPath: typeof params.docPath === "string" ? params.docPath : focusedDoc,
        surface: typeof params.surface === "string" ? params.surface as DocSurface : undefined,
        recentAuthorTurns: extractRecentTurns(ctx, 4, true),
      });
      return { content: [{ type: "text", text: advice }] };
    },
  });

  const runBootstrap = async (ctx: PiExtensionContextLike, overwrite: boolean, dryRun: boolean) => {
    const { repoRoot, config } = await resolveWorkspace(ctx);
    const result = await bootstrapWorkspace({ repoRoot, config, llm: getLlm(ctx), overwrite, dryRun });
    if (!result.dryRun) noteWorkspaceChange(repoRoot, describeBootstrap(result));
    return result;
  };
  const describeBootstrap = (result: Awaited<ReturnType<typeof bootstrapWorkspace>>) => {
    const files = result.files.length ? result.files.join(", ") : "no guide changes";
    return `${result.dryRun ? "Preview" : "Workspace setup complete"}. ${Object.keys(result.docs).length} configured documents. Guides: ${files}.`;
  };

  pi.registerTool({
    name: "explore_wording",
    label: "Explore Wording",
    description:
      "Read-only, passage-scoped wording workshop safe to call during alignment or brainstorming. Optionally pass your own drafted proposals (and optional doc/section or freeform context); generates cold challengers, scores and ranks all options blindly, and returns tradeoffs and persists option references without modifying documents.",
    parameters: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          description: "What the phrasing, heading, opening, or paragraph needs to achieve.",
        },
        proposals: {
          type: "array",
          items: { type: "string" },
          description: "Optional draft options to keep intact and benchmark blindly alongside cold challengers.",
        },
        doc: {
          type: "string",
          description: "Optional repo-relative doc path or slug to anchor surrounding context and bound plan.",
        },
        span: { type: "string", description: "Exact unique passage to vary." },
        block: { type: "string", description: "Block ID or range, such as 2.1..2.2." },
        angles: { type: "array", items: { type: "string" }, description: "Distinct exploratory framing angles." },
        section: {
          type: "string",
          description: "Optional H2/H3 heading or __lead__ when anchored to a doc.",
        },
        context: {
          type: "string",
          description: "Optional surrounding text, sibling headings, or verified facts (especially useful when unanchored).",
        },
        surface: {
          type: "string",
          description: "Optional surface name for loading surface guides when unanchored.",
        },
        count: {
          type: "number",
          description: "Number of cold divergent challengers to generate (default 2, clamped 1..3).",
        },
        provider: {
          type: "string",
          description: "Optional provider override for the writer and reviewer.",
        },
        model: {
          type: "string",
          description: "Optional model override for the writer and reviewer.",
        },
        reasoning: {
          type: "string",
          enum: ["none", "low", "medium", "high"],
          description: "Optional reasoning effort override.",
        },
      },
      required: ["goal"],
    },
    async execute(_id, params, _sig, _upd, ctx) {
      try {
        const goal = typeof params.goal === "string" ? params.goal.trim() : "";
        if (!goal) {
          return {
            content: [{ type: "text", text: "`goal` is required for explore_wording." }],
            details: { ok: false, error: "missing_goal" },
          };
        }
        const { repoRoot, config: baseConfig } = await resolveWorkspace(ctx);
        const explicitDoc = typeof params.doc === "string" && params.doc.trim() ? params.doc.trim() : undefined;
        const section = typeof params.section === "string" && params.section.trim() ? params.section.trim() : undefined;
        const span = typeof params.span === "string" ? params.span : undefined;
        const block = typeof params.block === "string" ? params.block : undefined;
        const effectiveDoc = explicitDoc ?? ((section || span || block) && focusedDoc ? focusedDoc : undefined);
        const resolvedEffectiveDoc = effectiveDoc ? resolveDocEntry(baseConfig, effectiveDoc) : undefined;
        if (resolvedEffectiveDoc) {
          lastActiveDoc = resolvedEffectiveDoc.entry.target;
        }
        const surface = typeof params.surface === "string" && params.surface.trim()
          ? (params.surface.trim() as DocSurface)
          : resolvedEffectiveDoc
            ? resolvedEffectiveDoc.entry.surface
            : "guide";

        const overridden = applyPerCallRoleOverride(baseConfig, ["writer", "critic"], params, ctx);
        const withWriter = withCrossFamilyRole(overridden, "writer", ctx, ctx.model?.provider, surface);
        const config = withCrossFamilyRole(withWriter, "critic", ctx, ctx.model?.provider, surface);

        const proposals = Array.isArray(params.proposals)
          ? params.proposals.filter((item): item is string => typeof item === "string")
          : undefined;
        const count = typeof params.count === "number" ? params.count : undefined;

        const result = await exploreWording({
          repoRoot,
          config,
          llm: getLlm(ctx),
          goal,
          ...(proposals ? { proposals } : {}),
          ...(effectiveDoc ? { doc: effectiveDoc } : {}),
          ...(section ? { section } : {}),
          span, block, angles: Array.isArray(params.angles) ? params.angles.map(String) : undefined,
          ...(typeof params.context === "string" && params.context.trim() ? { context: params.context.trim() } : {}),
          ...(typeof params.surface === "string" && params.surface.trim() ? { surface } : {}),
          ...(count !== undefined ? { count } : {}),
        });

        const headerLines: string[] = [
          `Wording exploration (${result.surface}${result.doc ? ` | ${result.doc}${result.section ? ` :: ${result.section}` : result.block ? ` :: block ${result.block}` : ""}` : " | unanchored"})${result.closeCall ? " [close call]" : ""}`,
          `Goal: ${result.goal}`,
          `explore_id: ${result.exploreId}`,
        ];
        if (result.coldChallengerOutscoredEditorial) {
          headerLines.push("Note: A cold challenger outscored Editorial's own proposal(s) in blind ranking.");
        }
        if (result.pairwiseRationale) {
          headerLines.push(`Top-2 check: ${result.pairwiseRationale}`);
        }

        const formatPillars = (p: ReviewerPillarScores) =>
          `altitude ${p.altitude} | voice ${p.voice_anti_slop} | grounding ${p.grounding} | concision ${p.concision}`;

        const blocks = result.ranked.map((opt) => {
          const lines = [
            `#### #${opt.rank} [${opt.source}] - ${opt.average.toFixed(1)}/5 (${formatPillars(opt.pillars)})`,
            `Reference: explore:${result.exploreId}:${opt.rank}`,
            `Angle: ${opt.angle}`,
            opt.text,
            `Tradeoff: ${opt.tradeoff}`,
          ];
          if (opt.notes.length > 0) {
            lines.push(`Notes: ${opt.notes.join("; ")}`);
          }
          return lines.join("\n");
        });

        return {
          content: [{ type: "text", text: [...headerLines, "", ...blocks].join("\n\n") }],
          details: {
            ok: true,
            ...result,
          },
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          details: { ok: false },
        };
      }
    },
  });

  pi.registerTool({
    name: "bootstrap_workspace",
    label: "Bootstrap Workspace",
    description: "Discover documents and briefs, update workspace configuration, and synthesize missing editorial guides.",
    parameters: {
      type: "object",
      properties: {
        dryRun: {
          type: "boolean",
          description: "Preview discovered documents and synthesized guides without writing files.",
        },
        overwrite: {
          type: "boolean",
          description: "Regenerate existing .proser/ guides instead of preserving them.",
        },
      },
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const result = await runBootstrap(ctx, params.overwrite === true, params.dryRun === true);
      return { content: [{ type: "text", text: describeBootstrap(result) }], details: result };
    },
  });

  pi.registerCommand("proser-init", {
    description: "Discover documents and generate editorial guides. Use --dry-run to preview or --overwrite to regenerate guides.",
    async handler(args, ctx) {
      const flags = args.trim().split(/\s+/);
      const result = await runBootstrap(ctx, flags.includes("--overwrite"), flags.includes("--dry-run"));
      ctx.ui?.notify?.(describeBootstrap(result), "info");
    },
  });

  pi.registerTool({
    name: "capture_exemplar",
    label: "Capture Exemplar",
    description: "Save a human edit or explicitly accepted rewrite after the author approves the exact Before and After passages. Pass a pending ID to capture a manual edit or comparison pick.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" }, title: { type: "string" }, surface: { type: "string" },
        source: { type: "string", enum: ["human_edit", "accepted_compare", "accepted_rewrite"] },
        doc: { type: "string" }, before: { type: "string" }, after: { type: "string" },
        note: { type: "string" }, tags: { type: "array", items: { type: "string" } },
        scope: { type: "string", enum: ["repo", "global"] },
      },
    },
    async execute(_id, params, _sig, _upd, ctx) {
      const { repoRoot } = await resolveWorkspace(ctx);
      const text = (message: string) => ({ content: [{ type: "text" as const, text: message }] });
      const entries = await readPendingExemplars(repoRoot);
      const pending = entries.find(entry => entry.id === params.id);
      if (!pending && params.source !== "accepted_rewrite") {
        return text(entries.length ? entries.map(entry => entry.id + " " + entry.title + "\nBefore: " + entry.before + "\nAfter: " + entry.after).join("\n\n")
          : "No pending exemplars. Provide an explicitly accepted rewrite or save a human edit after it is detected.");
      }
      const entry = { ...(!pending ? params : pending), ...(typeof params.note === "string" ? { note: params.note } : {}) } as unknown as Exemplar;
      const scope = params.scope === "global" ? "global" : "repo";
      const approved = ctx.ui?.confirm
        ? await ctx.ui.confirm("Save exemplar?", ["Destination: " + scope + " / " + entry.surface, "Before: " + entry.before, "After: " + entry.after, entry.note ?? ""].join("\n"))
        : approvesExemplar(currentUserTurn, entry, scope, Boolean(pending), entries.length);
      if (!approved) return text("Saving requires explicit author approval.");
      try { return text("Saved exemplar to " + await captureExemplar(repoRoot, entry, scope) + "."); }
      catch (error) { return text(String(error)); }
    },
  });

  pi.registerCommand("proser-exemplar", {
    description: "List pending exemplars or save one with /proser-exemplar <id> [global].",
    async handler(args, ctx) {
      const { repoRoot } = await resolveWorkspace(ctx);
      const [id, scope] = args.trim().split(/\s+/);
      try {
        const entries = await readPendingExemplars(repoRoot);
        const entry = entries.find(candidate => candidate.id === id);
        if (entry && (!scope || scope === "global")) {
          ctx.ui?.notify?.("Saved exemplar to " + await captureExemplar(repoRoot, entry, scope === "global" ? "global" : "repo") + ".", "info");
        } else {
          ctx.ui?.notify?.(entries.map(candidate => candidate.id + " " + candidate.title + "\nBefore: " + candidate.before + "\nAfter: " + candidate.after).join("\n\n") || "No pending exemplars.", "info");
        }
      } catch (error) { ctx.ui?.notify?.(String(error), "warning"); }
    },
  });

  pi.registerTool({
    name: "lint_doc",
    label: "Lint Document",
    description: "Run read-only deterministic and focused prose lint checks on a document.",
    parameters: { type: "object", properties: { doc: { type: "string" } } },
    async execute(_id, params, _sig, _upd, ctx) {
      const target = await resolveTargetDoc(ctx, typeof params.doc === "string" ? params.doc : undefined);
      if (!target.ok) return { content: [{ type: "text", text: target.message }], details: { error: "missing_doc" } };
      lastActiveDoc = target.entry.target;
      const result = await runLintPipeline({ repoRoot: target.repoRoot, docConfig: target.entry, config: target.config, llm: getLlm(ctx) });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: { ...result } };
    },
  });

  pi.registerTool({
    name: "critique_doc",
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
      lastActiveDoc = entry.target;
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
            opening: docText ?? undefined,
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
      lastActiveDoc = undefined;
      lastWarningScopeKey = getWarningScopeKey(resolved, ctx);
      clearWorkspaceWarnings();
      persistWorkspace(ctx);
      const { rawConfig, paseoEnabled } = await resolveWorkspace(ctx);
      checkConfiguredModels(rawConfig, ctx);
      syncActiveTools();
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
    description: "Toggle the Paseo backend for delegated agents (/proser-paseo on|off)",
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
      syncActiveTools();
      const resolvedFocus = focusedDoc ? resolveDocEntry(config, focusedDoc).entry.target : undefined;
      ctx.ui?.setStatus?.("proser", formatStatusBar(paseoEnabled, resolvedFocus));
      ctx.ui?.notify?.(
        `Paseo delegation ${paseoEnabled ? "enabled" : "disabled"}.`,
        "info",
      );
    },
  });

  pi.registerCommand("proser-write", {
    description: "Apply the agreed edits with native authoring (optional direction).",
    handler(args) {
      const note = args.trim();
      pi.sendUserMessage?.(
        note
          ? `Apply the agreed edits with native edit or write. Direction: ${note}`
          : "Apply the agreed changes with native edit or write.",
      );
    },
  });

  pi.registerCommand("proser-fresh", {
    description: "Generate fresh draft alternatives (optional direction).",
    handler(args) {
      const note = args.trim();
      pi.sendUserMessage?.(
        note
          ? `Generate fresh draft alternatives with this direction: ${note}`
          : "Generate fresh draft alternatives for the document we are discussing.",
      );
    },
  });

  pi.registerCommand("proser-critique", {
    description: "Run an independent 3rd-party editorial critique (optional doc path)",
    handler(args) {
      const docArg = args.trim();
      pi.sendUserMessage?.(
        docArg
          ? `Run critique_doc (mode: 'editorial', doc: '${docArg}') and share your candid reaction before making any edits.`
          : "Run critique_doc (mode: 'editorial') on the document we're discussing and share your candid reaction before making any edits.",
      );
    },
  });

  pi.registerCommand("proser-recalibrate", {
    description:
      "Optional diagnostic reset when a thread loops or drifts; use /compact for ordinary summaries (/proser-recalibrate [--diagnostic|--neutral] [note])",
    async handler(args, ctx) {
      const { mode, userNote } = parseRecalibrateArgs(args);

      if (ctx.compact) {
        pendingRecalibration = { mode, userNote };
        ctx.compact({
          ...(userNote ? { customInstructions: userNote } : {}),
          onComplete: () => {
            pendingRecalibration = null;
            resetEditorialContext();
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
        resetEditorialContext();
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

  pi.registerCommand("proser-coach", {
    description:
      "Toggle the Alignment Co-Agent and whisper visibility (/proser-coach [on|off|show|hide])",
    async handler(args, ctx) {
      const { config } = await resolveWorkspace(ctx);
      const token = args.trim().toLowerCase();
      if (token === "on" || token === "true") {
        alignmentCoachEnabledOverride = true;
      } else if (token === "off" || token === "false") {
        alignmentCoachEnabledOverride = false;
      } else if (token === "show") {
        displayWhispersOverride = true;
      } else if (token === "hide") {
        displayWhispersOverride = false;
      } else {
        const current = alignmentCoachEnabledOverride ?? (config.alignmentCoach?.enabled !== false);
        alignmentCoachEnabledOverride = !current;
      }
      const enabled = alignmentCoachEnabledOverride ?? (config.alignmentCoach?.enabled !== false);
      const visible = displayWhispersOverride ?? (config.alignmentCoach?.displayWhispers !== false);
      ctx.ui?.notify?.(
        `Alignment Co-Agent is ${enabled ? "enabled" : "disabled"} (whispers ${visible ? "visible" : "hidden"}).`,
        "info",
      );
    },
  });

  pi.registerCommand("proser-doctor", {
    description: "Check editorial guides. Use --deterministic or --no-llm to skip the editorial audit.",
    async handler(args, ctx) {
      const flags = args.trim().split(/\s+/).filter(Boolean);
      if (flags.some(flag => flag !== "--deterministic" && flag !== "--no-llm")) {
        ctx.ui?.notify?.("Usage: /proser-doctor [--deterministic|--no-llm]", "warning");
        return;
      }
      const { repoRoot, config } = await resolveWorkspace(ctx);
      const result = await runGuideDoctor({ repoRoot, config, includeLlmAudit: false });
      ctx.ui?.notify?.(formatGuideDoctorReport(result), result.findings.length ? "warning" : "info");
      if (!flags.length) {
        pi.sendUserMessage?.("Run audit_guides and review any proposed guide cleanups with me before applying changes.");
      }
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
        `Focus: ${focusLabel} | Docs: ${docSummary} | Paseo backend: ${paseoEnabled ? "on" : "off"}`,
        "info",
      );
    },
  });
}
