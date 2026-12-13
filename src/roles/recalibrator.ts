import path from "node:path";
import type { LlmClient, ProserConfig, ReasoningEffort } from "../types.js";
import { resolveRoleConfig, slugifyDoc } from "../workspace/config.js";
import { writeFileAtomic } from "../workspace/fs.js";

export type RecalibrationMode = "diagnostic" | "neutral";

export const MAX_HANDOFF_TOKENS = 1500;
export const RECALIBRATION_CONTEXT_TOKEN_THRESHOLD = 80_000;
export const RECALIBRATION_TONAL_REVISION_THRESHOLD = 2;

const MAX_TOOL_RESULT_CHARS = 16_000;
const DEFAULT_MAX_TRANSCRIPT_CHARS = 160_000;
const MAX_DOC_EXCERPT_CHARS = 40_000;
const MAX_PLAN_CHARS = 32_000;
const MAX_RUBRIC_CHARS = 16_000;

export const SECTION_1_HEADING = "## 1. Locked user invariants & settled product truths";
export const SECTION_2_HEADING = "## 2. Traps & dead ends from prior thread";
export const SECTION_3_HEADING = "## 3. Current document state & immediate next move";

export interface RecalibrationTranscriptTurn {
  role: string;
  content: unknown;
  toolName?: string;
}

export interface RecalibrationTargetDoc {
  path: string;
  absolutePath?: string;
  slug?: string;
  surface?: string;
  content?: string | null;
}

export interface RecalibrationPlanInput {
  path?: string;
  content?: string | null;
}

export interface BuildRecalibrationHandoffParams {
  transcript: string | readonly RecalibrationTranscriptTurn[] | readonly unknown[];
  targetDoc?: string | RecalibrationTargetDoc | null;
  plan?: string | RecalibrationPlanInput | null;
  shadowRubric?: string | unknown | null;
  mode?: RecalibrationMode;
  userNote?: string;
  previousSummary?: string;
  llm: LlmClient;
  config?: ProserConfig;
  modelOverride?: {
    provider: string;
    model: string;
    reasoning?: ReasoningEffort;
  };
  repoRoot?: string;
  docSlug?: string;
  now?: Date;
  maxTokens?: number;
}

export interface RecalibrationHandoffResult {
  handoff: string;
  mode: RecalibrationMode;
  estimatedTokens: number;
  handoffPath?: string;
  relativeHandoffPath?: string;
}

export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function formatHandoffTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    "-",
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join("");
}

export function parseRecalibrateArgs(rawArgs: string): {
  mode: RecalibrationMode;
  userNote?: string;
} {
  let mode: RecalibrationMode = "diagnostic";
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  const noteParts: string[] = [];

  for (const token of tokens) {
    if (token === "--neutral" || token === "mode=neutral") {
      mode = "neutral";
    } else if (token === "--diagnostic" || token === "mode=diagnostic") {
      mode = "diagnostic";
    } else {
      noteParts.push(token);
    }
  }

  const userNote = noteParts.join(" ").trim();
  return {
    mode,
    ...(userNote ? { userNote } : {}),
  };
}

export function shouldSuggestRecalibration(signals: {
  contextTokens?: number | null;
  consecutiveTonalRevisions?: number;
}): string | null {
  const reasons: string[] = [];
  if (
    typeof signals.contextTokens === "number" &&
    signals.contextTokens > RECALIBRATION_CONTEXT_TOKEN_THRESHOLD
  ) {
    const approxK = Math.round(signals.contextTokens / 1000);
    reasons.push(`Editorial agent context is ~${approxK}K tokens (over 80K)`);
  }
  if (
    typeof signals.consecutiveTonalRevisions === "number" &&
    signals.consecutiveTonalRevisions >= RECALIBRATION_TONAL_REVISION_THRESHOLD
  ) {
    reasons.push(`${signals.consecutiveTonalRevisions} consecutive tonal revisions on this doc`);
  }
  if (reasons.length === 0) {
    return null;
  }
  return `Fresh-eyes suggestion: ${reasons.join(" and ")}. Run /proser-recalibrate to distill locked invariants into a clean Editorial handoff.`;
}

function truncateText(text: string, maxChars: number, label = "truncated"): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n... (${label}: ${omitted} chars omitted)`;
}

function serializeMessageContent(content: unknown, isToolResult: boolean): string {
  if (typeof content === "string") {
    return isToolResult ? truncateText(content.trim(), MAX_TOOL_RESULT_CHARS) : content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const typed = block as {
      type?: string;
      text?: string;
      name?: string;
      arguments?: unknown;
    };
    if (typed.type === "thinking") {
      continue;
    }
    if (typed.type === "text" && typeof typed.text === "string" && typed.text.trim()) {
      const text = isToolResult
        ? truncateText(typed.text.trim(), MAX_TOOL_RESULT_CHARS)
        : typed.text.trim();
      parts.push(text);
    } else if (typed.type === "toolCall" && typeof typed.name === "string") {
      let argsPreview = "";
      if (typed.arguments && typeof typed.arguments === "object") {
        const rawArgs = JSON.stringify(typed.arguments);
        argsPreview = rawArgs.length > 240 ? `${rawArgs.slice(0, 240)}...` : rawArgs;
      }
      parts.push(`[toolCall: ${typed.name}(${argsPreview})]`);
    }
  }
  return parts.join("\n").trim();
}

function serializeSingleEntry(entry: unknown): string | null {
  if (!entry || typeof entry !== "object") return null;
  const obj = entry as Record<string, unknown>;

  // Pi session branch entry: { type: "compaction", summary: "..." }
  if (obj.type === "compaction" && typeof obj.summary === "string" && obj.summary.trim()) {
    return `[Previous handoff summary]:\n${obj.summary.trim()}`;
  }

  // Pi session branch entry: { type: "message", message: { role, content, toolName } }
  const msg =
    obj.type === "message" && obj.message && typeof obj.message === "object"
      ? (obj.message as Record<string, unknown>)
      : typeof obj.role === "string"
        ? obj
        : null;

  if (!msg || typeof msg.role !== "string") {
    return null;
  }

  const role = msg.role;
  const isToolResult = role === "toolResult";
  const body = serializeMessageContent(msg.content, isToolResult);
  if (!body) return null;

  if (role === "user") return `[User]: ${body}`;
  if (role === "assistant") return `[Assistant]: ${body}`;
  if (role === "toolResult") {
    const toolLabel = typeof msg.toolName === "string" && msg.toolName ? ` (${msg.toolName})` : "";
    return `[Tool result${toolLabel}]: ${body}`;
  }
  return `[${role}]: ${body}`;
}

export function serializeTranscriptForRecalibration(
  transcript: string | readonly RecalibrationTranscriptTurn[] | readonly unknown[],
  options?: { maxChars?: number },
): string {
  const maxChars = options?.maxChars ?? DEFAULT_MAX_TRANSCRIPT_CHARS;
  const serialized =
    typeof transcript === "string"
      ? transcript.trim()
      : transcript
          .map((entry) => serializeSingleEntry(entry))
          .filter((line): line is string => Boolean(line))
          .join("\n\n");

  if (serialized.length <= maxChars) {
    return serialized;
  }

  // Preserve both early turns (where Locked Invariants are established) and recent turns (where ruts/pivots occurred).
  const headChars = Math.floor(maxChars * 0.35);
  const tailChars = Math.max(0, maxChars - headChars - 80);
  const omitted = serialized.length - headChars - tailChars;
  return [
    serialized.slice(0, headChars).trimEnd(),
    `\n[... ${omitted} middle transcript chars omitted for budget ...]\n`,
    serialized.slice(serialized.length - tailChars).trimStart(),
  ].join("\n");
}

export function buildRecalibratorSystemPrompt(mode: RecalibrationMode): string {
  const modeGuidance =
    mode === "diagnostic"
      ? `Framing mode: DIAGNOSTIC
- Identify where the prior thread got stuck, overcorrected, drifted in altitude or cadence, piled up negative constraints, or misread the author's intent.
- Name those failure loops and tonal swings directly in Section 2 so the next session avoids repeating them.
- Preserve settled decisions in Section 1 verbatim unless the author explicitly reversed them later; diagnosing a trapped thread never justifies discarding settled alignment.`
      : `Framing mode: NEUTRAL
- Summarize the prior thread objectively without casting the previous assistant as adversarial.
- In Section 2, record retired angles, rejected directions, and tonal boundaries neutrally as paths already explored and set aside.
- Preserve every settled decision in Section 1 verbatim and keep the handoff crisp and forward-looking.`;

  return `You are an editorial handoff distiller preparing a clean-slate brief from a long or looping writing session for a fresh editor context.

${modeGuidance}

Output requirements:
- Keep the handoff at or under 1,500 tokens. Be terse, concrete, and information-dense.
- Omit full document prose, long chat quotes, raw tool dumps, and Unicode em dashes.
- Use these exact three level-2 markdown headings in order:

${SECTION_1_HEADING}
- Preserve settled user decisions verbatim wherever stated explicitly. Never discard, soften, or silently renegotiate them.
- Include agreed reader/audience, document goal, scope boundaries (what belongs here vs. linked docs), verified commands/flags/product truths, and settled style anchors.

${SECTION_2_HEADING}
- List specific overcorrections, tonal swings, or dead-end angles from the prior thread so the next editor avoids them.
- Keep each bullet to one concrete pattern and the boundary to hold instead.

${SECTION_3_HEADING}
- State the exact path to the target document and editorial brief when known.
- Summarize the current draft state in 1 to 2 bullets.
- State the single clearest immediate next editorial move (incorporating any explicit user note).`;
}

function normalizeTargetDoc(
  targetDoc: BuildRecalibrationHandoffParams["targetDoc"],
): RecalibrationTargetDoc | null {
  if (!targetDoc) return null;
  if (typeof targetDoc === "string") {
    return { path: targetDoc };
  }
  return targetDoc;
}

function normalizePlan(
  plan: BuildRecalibrationHandoffParams["plan"],
): RecalibrationPlanInput | null {
  if (!plan) return null;
  if (typeof plan === "string") {
    const trimmed = plan.trim();
    if (!trimmed) return null;
    if (!trimmed.includes("\n") && trimmed.endsWith(".md")) {
      return { path: trimmed };
    }
    return { content: trimmed };
  }
  return plan;
}

function formatShadowRubric(shadowRubric: unknown): string | null {
  if (shadowRubric === null || shadowRubric === undefined) return null;
  if (typeof shadowRubric === "string") {
    const trimmed = shadowRubric.trim();
    return trimmed ? truncateText(trimmed, MAX_RUBRIC_CHARS, "rubric truncated") : null;
  }
  try {
    const json = JSON.stringify(shadowRubric, null, 2);
    return json ? truncateText(json, MAX_RUBRIC_CHARS, "rubric truncated") : null;
  } catch {
    return null;
  }
}

function buildUserPayload(params: {
  serializedTranscript: string;
  targetDoc: RecalibrationTargetDoc | null;
  plan: RecalibrationPlanInput | null;
  shadowRubricText: string | null;
  userNote?: string;
  previousSummary?: string;
}): string {
  const sections: string[] = [];

  if (params.userNote?.trim()) {
    sections.push(`## User note\n${params.userNote.trim()}`);
  }

  const docMeta: string[] = [];
  if (params.targetDoc?.path) {
    docMeta.push(`Target document: ${params.targetDoc.path}`);
  }
  if (params.targetDoc?.surface) {
    docMeta.push(`Surface: ${params.targetDoc.surface}`);
  }
  if (params.plan?.path) {
    docMeta.push(`Editorial brief path: ${params.plan.path}`);
  }
  if (docMeta.length > 0) {
    sections.push(`## Document references\n${docMeta.join("\n")}`);
  }

  if (params.plan?.content?.trim()) {
    sections.push(
      `## Current brief\n${truncateText(params.plan.content.trim(), MAX_PLAN_CHARS, "brief truncated")}`,
    );
  }

  if (params.targetDoc?.content?.trim()) {
    sections.push(
      `## Current document\n${truncateText(params.targetDoc.content.trim(), MAX_DOC_EXCERPT_CHARS, "doc truncated")}`,
    );
  }

  if (params.shadowRubricText) {
    sections.push(`## Active style preferences\n${params.shadowRubricText}`);
  }

  if (params.previousSummary?.trim()) {
    sections.push(
      `## Previous handoff summary\n${truncateText(params.previousSummary.trim(), 4000, "previous summary truncated")}`,
    );
  }

  sections.push(
    `## Prior session transcript\n${params.serializedTranscript || "(empty transcript)"}`,
  );

  return sections.join("\n\n");
}

function splitSections(raw: string): {
  sec1: string;
  sec2: string;
  sec3: string;
} | null {
  const s1Match = /^##\s*1\..*$/m.exec(raw);
  const s2Match = /^##\s*2\..*$/m.exec(raw);
  const s3Match = /^##\s*3\..*$/m.exec(raw);
  if (!s1Match || !s2Match || !s3Match) {
    return null;
  }
  const s1Start = s1Match.index + s1Match[0].length;
  const s2Start = s2Match.index + s2Match[0].length;
  const s3Start = s3Match.index + s3Match[0].length;
  if (!(s1Match.index < s2Match.index && s2Match.index < s3Match.index)) {
    return null;
  }
  return {
    sec1: raw.slice(s1Start, s2Match.index).trim(),
    sec2: raw.slice(s2Start, s3Match.index).trim(),
    sec3: raw.slice(s3Start).trim(),
  };
}

function trimLinesToCharBudget(body: string, maxChars: number, suffix: string): string {
  if (body.length <= maxChars) return body;
  const lines = body.split("\n");
  const kept: string[] = [];
  let used = 0;
  const limit = Math.max(0, maxChars - suffix.length - 1);
  for (const line of lines) {
    const nextUsed = used + (kept.length > 0 ? 1 : 0) + line.length;
    if (nextUsed > limit) break;
    kept.push(line);
    used = nextUsed;
  }
  if (kept.length === 0 && limit > 0) {
    return `${body.slice(0, limit).trimEnd()}\n${suffix}`;
  }
  return [...kept, suffix].join("\n");
}

export function enforceHandoffStructureAndBudget(
  raw: string,
  options: {
    maxTokens: number;
    targetDocPath?: string;
    planPath?: string;
    userNote?: string;
  },
): string {
  const maxChars = options.maxTokens * 4;
  const trimmed = raw.trim();
  const parsed = splitSections(trimmed);
  const body = parsed ? [parsed.sec1, parsed.sec2, parsed.sec3].join("\n") : trimmed;
  if (!/[\p{L}\p{N}]/u.test(body.replace(/^ {0,3}#{1,6}[ \t]+.*$/gm, ""))) {
    throw new Error("Editorial recalibration returned no usable handoff content.");
  }

  let sec1 = parsed?.sec1 ?? "";
  let sec2 = parsed?.sec2 ?? "";
  let sec3 = parsed?.sec3 ?? "";

  if (!parsed) {
    sec1 = trimmed;
    sec2 = "- Prior thread distilled into a clean slate.";
    sec3 = options.userNote?.trim()
      ? `- Next move: ${options.userNote.trim()}`
      : "- Next move: inspect the current document and confirm the next editorial pass with the user.";
  }

  const requiredRefs: string[] = [];
  if (options.targetDocPath && !sec3.includes(options.targetDocPath)) {
    requiredRefs.push(`- Target document: \`${options.targetDocPath}\``);
  }
  if (options.planPath && !sec3.includes(options.planPath)) {
    requiredRefs.push(`- Editorial brief: \`${options.planPath}\``);
  }
  if (requiredRefs.length > 0) {
    sec3 = [...requiredRefs, sec3].filter(Boolean).join("\n");
  }

  const assemble = (a: string, b: string, c: string) =>
    [
      SECTION_1_HEADING,
      a || "- (none recorded)",
      "",
      SECTION_2_HEADING,
      b || "- (none recorded)",
      "",
      SECTION_3_HEADING,
      c || "- (none recorded)",
    ].join("\n");

  const initial = assemble(sec1, sec2, sec3);
  if (initial.length <= maxChars) {
    return initial;
  }

  // Always preserve Section 1 (Locked user invariants) first, then Section 3 (paths + next move),
  // trimming Section 2 before touching Section 3 or Section 1.
  const headingsOverhead =
    SECTION_1_HEADING.length +
    SECTION_2_HEADING.length +
    SECTION_3_HEADING.length +
    10;
  const availableBodyChars = Math.max(200, maxChars - headingsOverhead);

  const minSec3Budget = Math.min(sec3.length, Math.max(300, Math.floor(availableBodyChars * 0.25)));
  const maxSec1Budget = Math.max(200, availableBodyChars - minSec3Budget - 120);
  const keptSec1 =
    sec1.length <= maxSec1Budget
      ? sec1
      : trimLinesToCharBudget(sec1, maxSec1Budget, "- ... (invariants truncated at hard budget)");

  const remainingAfterSec1 = Math.max(120, availableBodyChars - keptSec1.length);
  const sec3Budget = Math.min(sec3.length, Math.max(minSec3Budget, Math.floor(remainingAfterSec1 * 0.45)));
  const keptSec3 =
    sec3.length <= sec3Budget
      ? sec3
      : trimLinesToCharBudget(sec3, sec3Budget, "- ... (state trimmed to budget)");

  const sec2Budget = Math.max(60, remainingAfterSec1 - keptSec3.length);
  const keptSec2 =
    sec2.length <= sec2Budget
      ? sec2
      : trimLinesToCharBudget(
          sec2,
          sec2Budget,
          "- ... (additional traps trimmed to fit 1,500-token budget)",
        );

  const bounded = assemble(keptSec1, keptSec2, keptSec3);
  if (bounded.length <= maxChars) {
    return bounded;
  }
  return bounded.slice(0, maxChars).trimEnd();
}

export async function buildRecalibrationHandoff(
  params: BuildRecalibrationHandoffParams,
): Promise<RecalibrationHandoffResult> {
  const mode: RecalibrationMode = params.mode ?? "diagnostic";
  const maxTokens = params.maxTokens ?? MAX_HANDOFF_TOKENS;
  const targetDoc = normalizeTargetDoc(params.targetDoc);
  const plan = normalizePlan(params.plan);
  const shadowRubricText = formatShadowRubric(params.shadowRubric);
  const serializedTranscript = serializeTranscriptForRecalibration(params.transcript);

  const modelCfg = params.modelOverride
    ? {
        provider: params.modelOverride.provider,
        model: params.modelOverride.model,
        reasoning: params.modelOverride.reasoning ?? ("medium" as ReasoningEffort),
      }
    : params.config
      ? resolveRoleConfig(params.config, "planner")
      : {
          provider: "default",
          model: "default",
          reasoning: "medium" as ReasoningEffort,
        };

  const systemPrompt = buildRecalibratorSystemPrompt(mode);
  const userPayload = buildUserPayload({
    serializedTranscript,
    targetDoc,
    plan,
    shadowRubricText,
    userNote: params.userNote,
    previousSummary: params.previousSummary,
  });

  // Fresh read-only context: zero conversation history, zero tools.
  const response = await params.llm.complete({
    role: "planner",
    provider: modelCfg.provider,
    model: modelCfg.model,
    reasoning: modelCfg.reasoning,
    systemPrompt,
    messages: [{ role: "user", content: userPayload }],
    tools: [],
    maxTokens: Math.max(16_384, maxTokens),
  });

  const handoff = enforceHandoffStructureAndBudget(response.text, {
    maxTokens,
    targetDocPath: targetDoc?.path,
    planPath: plan?.path,
    userNote: params.userNote,
  });
  const estimatedTokens = estimateTokenCount(handoff);

  let handoffPath: string | undefined;
  let relativeHandoffPath: string | undefined;

  if (params.repoRoot) {
    const slug =
      params.docSlug ??
      targetDoc?.slug ??
      (targetDoc?.path ? slugifyDoc(targetDoc.path) : "workspace");
    const ts = formatHandoffTimestamp(params.now ?? new Date());
    relativeHandoffPath = `.proser/handoffs/${slug}-${ts}.md`;
    handoffPath = path.resolve(params.repoRoot, relativeHandoffPath);
    await writeFileAtomic(handoffPath, `${handoff.trimEnd()}\n`);
  }

  return {
    handoff,
    mode,
    estimatedTokens,
    ...(handoffPath ? { handoffPath } : {}),
    ...(relativeHandoffPath ? { relativeHandoffPath } : {}),
  };
}
