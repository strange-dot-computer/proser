import path from "node:path";
import type {
  DocConfig,
  EditorialCritique,
  EditorialCritiqueCategory,
  EditorialCritiqueFinding,
  LlmClient,
  PairwiseReviewResult,
  PreferenceAttribution,
  PreferenceSignal,
  ProserConfig,
  ProseTelemetryReport,
  ReviewerLintWarning,
  ReviewerPillar,
  ReviewerPillarScores,
  RubricTier,
  SlopTriageScores,
  SlopTriageDefectKind,
} from "../types.js";
import { resolveLayeredGuides, resolveRoleConfig } from "../workspace/config.js";
import type { DraftClassifier } from "./fork-drafter.js";
import {
  loadShadowRubric,
  renderShadowRubricForReviewer as formatShadowRubricForReviewer,
  selectReviewerShadowChecks,
} from "../workspace/shadow-rubric.js";
import { readTextIfExists } from "../workspace/fs.js";
import {
  buildEditorialCriticPrompt,
  buildPairwiseReviewerPrompt,
} from "./prompts.js";
import {
  completeWithTerminalTool,
  SUBMIT_EDITORIAL_REVIEW_TOOL,
  SUBMIT_PAIRWISE_REVIEW_TOOL,
} from "./structured-output.js";

const MAX_CRITIC_FINDINGS = 3;
const MAX_LINT_WARNINGS = 5;

const REVIEWER_PILLARS: readonly ReviewerPillar[] = [
  "altitude",
  "voice_anti_slop",
  "grounding",
  "concision",
] as const;

const VALID_CATEGORIES = new Set<EditorialCritiqueCategory>([
  "structure",
  "framing",
  "caveat",
  "altitude",
  "jargon",
  "voice",
]);

export interface EditorialCriticParams {
  repoRoot: string;
  docConfig: DocConfig;
  config: ProserConfig;
  llm: LlmClient;
  /** Optional in-memory draft to evaluate instead of reading docConfig.target from disk. */
  draft?: string;
  /** Optional editorial plan override; pass `null` to omit, or omit to load `docConfig.plan` when present. */
  plan?: string | null;
  /** Optional Editorial direction for this pass. */
  direction?: string | null;
  telemetry?: ProseTelemetryReport | null;
  slopTriage?: SlopTriageScores | null;
  shadowRubric?: string | null;
}

export interface PairwiseReviewerParams {
  repoRoot: string;
  docConfig: DocConfig;
  config: ProserConfig;
  llm: LlmClient;
  draftA: string;
  draftB: string;
  /** Optional editorial plan override; pass `null` to omit, or omit to load `docConfig.plan` when present. */
  plan?: string | null;
  /** Optional Editorial direction for this pass. */
  direction?: string | null;
  shadowRubric?: string | null;
  telemetryA?: ProseTelemetryReport | null;
  telemetryB?: ProseTelemetryReport | null;
  slopTriageA?: SlopTriageScores | null;
  slopTriageB?: SlopTriageScores | null;
}

interface RawCriticResponse {
  status?: "pass" | "critique";
  pillars?: Partial<Record<ReviewerPillar, unknown>>;
  summary?: unknown;
  findings?: unknown;
  lintWarnings?: unknown;
  preferenceSignals?: unknown;
}

interface RawPairwisePassResponse {
  winner?: unknown;
  scoresA?: Partial<Record<ReviewerPillar, unknown>>;
  scoresB?: Partial<Record<ReviewerPillar, unknown>>;
  rationale?: unknown;
  remainingDefects?: unknown;
  lintWarnings?: unknown;
  preferenceAttribution?: unknown;
}

export function normalizeForQuoteMatch(text: string): string {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function stripInlineMarkdown(text: string): string {
  return text.replace(/[*_`~]/g, "");
}

export function isQuoteGroundedInDoc(quote: string, docContent: string): boolean {
  const normalizedQuote = normalizeForQuoteMatch(quote);
  if (!normalizedQuote) return false;

  const normalizedDoc = normalizeForQuoteMatch(docContent);
  if (normalizedDoc.includes(normalizedQuote)) return true;

  const strippedQuote = normalizeForQuoteMatch(stripInlineMarkdown(quote));
  if (!strippedQuote) return false;
  return normalizeForQuoteMatch(stripInlineMarkdown(docContent)).includes(strippedQuote);
}

function clampRubricTier(value: unknown): RubricTier | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded <= 1) return 1;
  if (rounded === 2) return 2;
  if (rounded === 3) return 3;
  if (rounded === 4) return 4;
  return 5;
}

function isReviewerPillar(value: unknown): value is ReviewerPillar {
  return (
    typeof value === "string" &&
    (REVIEWER_PILLARS as readonly string[]).includes(value)
  );
}

function inferPillarFromCategory(category: EditorialCritiqueCategory): ReviewerPillar {
  switch (category) {
    case "altitude":
      return "altitude";
    case "voice":
    case "caveat":
    case "jargon":
      return "voice_anti_slop";
    case "framing":
      return "grounding";
    case "structure":
      return "concision";
  }
}

function normalizeCategory(value: unknown): EditorialCritiqueCategory {
  return typeof value === "string" && VALID_CATEGORIES.has(value as EditorialCritiqueCategory)
    ? (value as EditorialCritiqueCategory)
    : "framing";
}

interface NormalizedFinding {
  finding: EditorialCritiqueFinding;
  pillar: ReviewerPillar;
  hasGroundedEvidence: boolean;
}

function normalizeFindings(
  rawFindings: unknown,
  docContent: string,
): NormalizedFinding[] {
  if (!Array.isArray(rawFindings)) return [];

  const results: NormalizedFinding[] = [];
  for (const raw of rawFindings) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const detail = typeof item.detail === "string" ? item.detail.trim() : "";
    if (!detail) continue;

    const category = normalizeCategory(item.category);
    const pillar = isReviewerPillar(item.pillar)
      ? item.pillar
      : inferPillarFromCategory(category);
    const section = typeof item.section === "string" ? item.section.trim() : "";
    const quote = typeof item.quote === "string" ? item.quote.trim() : "";
    const suggestion = typeof item.suggestion === "string" ? item.suggestion.trim() : "";
    const hasGroundedEvidence = Boolean(
      quote && suggestion && isQuoteGroundedInDoc(quote, docContent),
    );

    const finding: EditorialCritiqueFinding = {
      category,
      pillar,
      ...(section ? { section } : {}),
      ...(quote ? { quote } : {}),
      detail,
      suggestion,
    };

    results.push({ finding, pillar, hasGroundedEvidence });
  }

  return results;
}

async function resolveOptionalPlan(params: {
  repoRoot: string;
  docConfig: DocConfig;
  plan?: string | null;
}): Promise<string | null> {
  if (params.plan !== undefined) {
    return params.plan && params.plan.trim() ? params.plan.trim() : null;
  }
  if (!params.docConfig.plan) return null;
  const planPath = path.resolve(params.repoRoot, params.docConfig.plan);
  const content = await readTextIfExists(planPath);
  return content && content.trim() ? content.trim() : null;
}

function formatTelemetry(telemetry: ProseTelemetryReport): string {
  const lines: string[] = [
    `Summary: words=${telemetry.wordCount}, maxParagraphWords=${telemetry.maxParagraphWords}, sentenceLengthStdDev=${telemetry.sentenceLengthStdDev.toFixed(2)}, contractionRatio=${telemetry.contractionRatio.toFixed(2)}`,
  ];

  if (telemetry.repeatedOpeners.length > 0) {
    const openers = telemetry.repeatedOpeners
      .map((o) => `"${o.opener}" (${o.count}x @ lines ${o.lines.join(",")})`)
      .join("; ");
    lines.push(`Repeated openers: ${openers}`);
  }

  if (telemetry.advisoryFlags.length > 0) {
    lines.push("Advisory flags:");
    for (const flag of telemetry.advisoryFlags) {
      lines.push(`- [${flag.kind}] line ${flag.line}: ${flag.message} ("${flag.excerpt}")`);
    }
  }

  return lines.join("\n");
}

function formatSlopTriage(slopTriage: SlopTriageScores): string {
  const scoreEntries = Object.entries(slopTriage.scores)
    .filter(([, score]) => typeof score === "number" && Number.isFinite(score))
    .map(([kind, score]) => `${kind}=${(score as number).toFixed(2)}`);

  const lines: string[] = [];
  if (scoreEntries.length > 0) {
    lines.push(`Scores: ${scoreEntries.join(", ")}`);
  }

  if (slopTriage.flaggedParagraphs && slopTriage.flaggedParagraphs.length > 0) {
    lines.push("Flagged paragraphs:");
    for (const para of slopTriage.flaggedParagraphs) {
      const labels = Object.entries(para.labels)
        .filter(([, score]) => typeof score === "number" && Number.isFinite(score))
        .map(([kind, score]) => `${kind}=${(score as number).toFixed(2)}`)
        .join(", ");
      const excerpt = para.excerpt ? ` ("${para.excerpt}")` : "";
      lines.push(`- paragraph #${para.paragraphIndex} [${labels}]${excerpt}`);
    }
  }

  return lines.join("\n");
}

function buildSingleDraftUserMessage(params: {
  docContent: string;
  plan: string | null;
  direction?: string | null;
  telemetry?: ProseTelemetryReport | null;
  slopTriage?: SlopTriageScores | null;
}): string {
  const sections: string[] = [];

  if (params.plan) {
    sections.push(`## Editorial brief\n${params.plan}`);
  }
  const trimmedDirection = params.direction?.trim();
  if (trimmedDirection) {
    sections.push(`## Editorial direction for this pass\n${trimmedDirection}`);
  }
  if (params.telemetry) {
    sections.push(`## Draft metrics\n${formatTelemetry(params.telemetry)}`);
  }
  if (params.slopTriage) {
    const formatted = formatSlopTriage(params.slopTriage);
    if (formatted) {
      sections.push(`## Flagged passages\n${formatted}`);
    }
  }

  sections.push(`## Draft\n${params.docContent}`);
  return sections.join("\n\n");
}

function formatPairwiseDraftBlock(
  label: "Draft A" | "Draft B",
  draft: string,
  telemetry?: ProseTelemetryReport | null,
  slopTriage?: SlopTriageScores | null,
): string {
  const parts: string[] = [`## ${label}`, draft];
  if (telemetry) {
    parts.push(`### ${label} metrics\n${formatTelemetry(telemetry)}`);
  }
  if (slopTriage) {
    const formatted = formatSlopTriage(slopTriage);
    if (formatted) {
      parts.push(`### ${label} flagged passages\n${formatted}`);
    }
  }
  return parts.join("\n\n");
}

function buildPairwiseUserMessage(params: {
  plan: string | null;
  direction?: string | null;
  slotA: {
    draft: string;
    telemetry?: ProseTelemetryReport | null;
    slopTriage?: SlopTriageScores | null;
  };
  slotB: {
    draft: string;
    telemetry?: ProseTelemetryReport | null;
    slopTriage?: SlopTriageScores | null;
  };
}): string {
  const sections: string[] = [];
  if (params.plan) {
    sections.push(`## Editorial brief\n${params.plan}`);
  }
  const trimmedDirection = params.direction?.trim();
  if (trimmedDirection) {
    sections.push(`## Editorial direction for this pass\n${trimmedDirection}`);
  }
  sections.push(
    formatPairwiseDraftBlock(
      "Draft A",
      params.slotA.draft,
      params.slotA.telemetry,
      params.slotA.slopTriage,
    ),
  );
  sections.push(
    formatPairwiseDraftBlock(
      "Draft B",
      params.slotB.draft,
      params.slotB.telemetry,
      params.slotB.slopTriage,
    ),
  );
  return sections.join("\n\n");
}

function normalizePillarScores(
  raw?: Partial<Record<ReviewerPillar, unknown>>,
): ReviewerPillarScores {
  return {
    altitude: clampRubricTier(raw?.altitude) ?? 3,
    voice_anti_slop: clampRubricTier(raw?.voice_anti_slop) ?? 3,
    grounding: clampRubricTier(raw?.grounding) ?? 3,
    concision: clampRubricTier(raw?.concision) ?? 3,
  };
}

function averagePillars(scores: ReviewerPillarScores): number {
  return (
    (scores.altitude + scores.voice_anti_slop + scores.grounding + scores.concision) /
    REVIEWER_PILLARS.length
  );
}

function normalizeWinner(
  value: unknown,
  scoresA: ReviewerPillarScores,
  scoresB: ReviewerPillarScores,
): "A" | "B" | "tie" {
  if (value === "A" || value === "B" || value === "tie") return value;
  const avgA = averagePillars(scoresA);
  const avgB = averagePillars(scoresB);
  if (avgA > avgB) return "A";
  if (avgB > avgA) return "B";
  return "tie";
}

function invertWinner(winner: "A" | "B" | "tie"): "A" | "B" | "tie" {
  if (winner === "A") return "B";
  if (winner === "B") return "A";
  return "tie";
}

function combineWinners(
  forward: "A" | "B" | "tie",
  swappedCanonical: "A" | "B" | "tie",
): { winner: "A" | "B" | "tie"; agreed: boolean; contradicted: boolean } {
  if (
    (forward === "A" && swappedCanonical === "B") ||
    (forward === "B" && swappedCanonical === "A")
  ) {
    return { winner: "tie", agreed: false, contradicted: true };
  }
  if (forward === swappedCanonical) {
    return { winner: forward, agreed: true, contradicted: false };
  }
  return {
    winner: forward !== "tie" ? forward : swappedCanonical,
    agreed: false,
    contradicted: false,
  };
}

function reconcilePillarScores(
  first: ReviewerPillarScores,
  second: ReviewerPillarScores,
): { scores: ReviewerPillarScores; average: number } {
  const scores: ReviewerPillarScores = {
    altitude: clampRubricTier((first.altitude + second.altitude) / 2) ?? 3,
    voice_anti_slop: clampRubricTier((first.voice_anti_slop + second.voice_anti_slop) / 2) ?? 3,
    grounding: clampRubricTier((first.grounding + second.grounding) / 2) ?? 3,
    concision: clampRubricTier((first.concision + second.concision) / 2) ?? 3,
  };
  const exactAverage = (averagePillars(first) + averagePillars(second)) / 2;
  return { scores, average: Number(exactAverage.toFixed(1)) };
}

function normalizePreferenceSignals(raw: unknown): PreferenceSignal[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PreferenceSignal[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const status = rec.status === "met" || rec.status === "violated" ? rec.status : null;
    if (!id || !status || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, status });
  }
  return out;
}

function normalizePreferenceAttribution(
  raw: unknown,
  invertSlots = false,
): PreferenceAttribution[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PreferenceAttribution[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    let favored: "A" | "B" | "neither" | null =
      rec.favored === "A" || rec.favored === "B" || rec.favored === "neither"
        ? rec.favored
        : null;
    if (!id || !favored || seen.has(id)) continue;
    if (invertSlots) {
      favored = favored === "A" ? "B" : favored === "B" ? "A" : "neither";
    }
    seen.add(id);
    const note = typeof rec.note === "string" && rec.note.trim() ? rec.note.trim() : undefined;
    out.push({ id, favored, ...(note ? { note } : {}) });
  }
  return out;
}

function mergePreferenceAttribution(
  forward: readonly PreferenceAttribution[],
  swappedCanonical: readonly PreferenceAttribution[],
): PreferenceAttribution[] {
  const byId = new Map<string, { f?: PreferenceAttribution; s?: PreferenceAttribution }>();
  for (const item of forward) {
    byId.set(item.id, { ...(byId.get(item.id) ?? {}), f: item });
  }
  for (const item of swappedCanonical) {
    byId.set(item.id, { ...(byId.get(item.id) ?? {}), s: item });
  }
  const merged: PreferenceAttribution[] = [];
  for (const [id, pair] of byId.entries()) {
    const fFav = pair.f?.favored;
    const sFav = pair.s?.favored;
    let favored: "A" | "B" | "neither";
    if (fFav && sFav) {
      if ((fFav === "A" && sFav === "B") || (fFav === "B" && sFav === "A")) {
        favored = "neither";
      } else if (fFav === sFav) {
        favored = fFav;
      } else {
        favored = fFav !== "neither" ? fFav : sFav;
      }
    } else {
      favored = fFav ?? sFav ?? "neither";
    }
    const note = pair.f?.note ?? pair.s?.note;
    merged.push({ id, favored, ...(note ? { note } : {}) });
  }
  return merged;
}

function deduplicateFindings(findings: EditorialCritiqueFinding[]): EditorialCritiqueFinding[] {
  const seen = new Set<string>();
  const unique: EditorialCritiqueFinding[] = [];
  for (const f of findings) {
    const key = normalizeForQuoteMatch(f.quote || f.detail);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(f);
    if (unique.length >= MAX_CRITIC_FINDINGS) break;
  }
  return unique;
}

function normalizeLintWarnings(
  rawWarnings: unknown,
  docContent: string,
): ReviewerLintWarning[] {
  if (!Array.isArray(rawWarnings)) return [];

  const results: ReviewerLintWarning[] = [];
  for (const raw of rawWarnings) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const quote = typeof item.quote === "string" ? item.quote.trim() : "";
    const detail = typeof item.detail === "string" ? item.detail.trim() : "";
    const suggestion = typeof item.suggestion === "string" ? item.suggestion.trim() : "";
    if (!quote || !detail || !suggestion || !isQuoteGroundedInDoc(quote, docContent)) continue;

    const rule = typeof item.rule === "string" ? item.rule.trim() : "";
    const section = typeof item.section === "string" ? item.section.trim() : "";
    results.push({
      ...(rule ? { rule } : {}),
      ...(section ? { section } : {}),
      quote,
      detail,
      suggestion,
    });
  }
  return results;
}

function deduplicateLintWarnings(
  warnings: readonly ReviewerLintWarning[],
  excludedFindings: readonly EditorialCritiqueFinding[] = [],
): ReviewerLintWarning[] {
  const seen = new Set<string>();
  for (const finding of excludedFindings) {
    const key = normalizeForQuoteMatch(finding.quote || finding.detail);
    if (key) seen.add(key);
  }
  const unique: ReviewerLintWarning[] = [];
  for (const warning of warnings) {
    const key = normalizeForQuoteMatch(warning.quote);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(warning);
    if (unique.length >= MAX_LINT_WARNINGS) break;
  }
  return unique;
}

export async function runEditorialCritic(
  params: EditorialCriticParams,
): Promise<EditorialCritique> {
  const roleCfg = resolveRoleConfig(params.config, "critic");
  const docContent =
    params.draft !== undefined
      ? params.draft
      : await readTextIfExists(path.resolve(params.repoRoot, params.docConfig.target));

  if (!docContent) {
    throw new Error(`Target document not found at ${params.docConfig.target}.`);
  }

  const [guides, plan] = await Promise.all([
    resolveLayeredGuides(params.repoRoot, params.config, params.docConfig.surface),
    resolveOptionalPlan(params),
  ]);

  const parsed = await completeWithTerminalTool<RawCriticResponse>({
    llm: params.llm,
    tool: SUBMIT_EDITORIAL_REVIEW_TOOL,
    request: {
      role: "critic",
      provider: roleCfg.provider,
      model: roleCfg.model,
      reasoning: roleCfg.reasoning,
      systemPrompt: buildEditorialCriticPrompt(params.docConfig.surface, {
        surfaceGuide: guides.surface,
        tasteGuide: guides.taste,
        reviewGuide: guides.review,
        shadowRubric: params.shadowRubric ?? null,
      }) + (guides.product ? `\n\n## Product context\n${guides.product}` : ""),
      messages: [
        {
          role: "user",
          content: buildSingleDraftUserMessage({
            docContent,
            plan,
            direction: params.direction,
            telemetry: params.telemetry,
            slopTriage: params.slopTriage,
          }),
        },
      ],
    },
  });
  const allFindings = normalizeFindings(parsed.findings, docContent);

  const pillars: ReviewerPillarScores = {
    altitude: 3,
    voice_anti_slop: 3,
    grounding: 3,
    concision: 3,
  };

  for (const pillar of REVIEWER_PILLARS) {
    const rawScore = clampRubricTier(parsed.pillars?.[pillar]);
    const hasGroundedForPillar = allFindings.some(
      (f) => f.pillar === pillar && f.hasGroundedEvidence,
    );

    if (rawScore !== null) {
      // Enforce quoted evidence for any score <= 2: unsubstantiated low scores cannot fail the gate.
      pillars[pillar] = rawScore <= 2 && !hasGroundedForPillar ? 3 : rawScore;
    } else {
      pillars[pillar] = hasGroundedForPillar ? 2 : 3;
    }
  }

  const hasLowPillar = REVIEWER_PILLARS.some((p) => pillars[p] <= 2);
  const groundedFindings = allFindings
    .filter((f) => f.hasGroundedEvidence)
    .sort((a, b) => pillars[a.pillar] - pillars[b.pillar])
    .slice(0, MAX_CRITIC_FINDINGS)
    .map((f) => f.finding);

  const status: "pass" | "critique" = hasLowPillar ? "critique" : "pass";
  const findings = status === "pass" ? [] : groundedFindings;
  const lintWarnings = deduplicateLintWarnings(
    normalizeLintWarnings(parsed.lintWarnings, docContent),
    findings,
  );

  const preferenceSignals = normalizePreferenceSignals(parsed.preferenceSignals);

  return {
    status,
    pillars,
    summary:
      typeof parsed.summary === "string" && parsed.summary.trim()
        ? parsed.summary.trim()
        : status === "pass"
          ? "Draft holds up cleanly on anchored editorial review."
          : "Editorial Reviewer flagged high-leverage rubric failures.",
    findings,
    ...(lintWarnings.length > 0 ? { lintWarnings } : {}),
    ...(preferenceSignals.length > 0 ? { preferenceSignals } : {}),
  };
}

export async function runPairwiseReviewer(
  params: PairwiseReviewerParams,
): Promise<PairwiseReviewResult> {
  const roleCfg = resolveRoleConfig(params.config, "critic");
  const [guides, plan] = await Promise.all([
    resolveLayeredGuides(params.repoRoot, params.config, params.docConfig.surface),
    resolveOptionalPlan(params),
  ]);

  const systemPrompt = buildPairwiseReviewerPrompt(params.docConfig.surface, {
    surfaceGuide: guides.surface,
    tasteGuide: guides.taste,
    reviewGuide: guides.review,
    shadowRubric: params.shadowRubric ?? null,
  }) + (guides.product ? `\n\n## Product context\n${guides.product}` : "");

  const forwardMessage = buildPairwiseUserMessage({
    plan,
    direction: params.direction,
    slotA: {
      draft: params.draftA,
      telemetry: params.telemetryA,
      slopTriage: params.slopTriageA,
    },
    slotB: {
      draft: params.draftB,
      telemetry: params.telemetryB,
      slopTriage: params.slopTriageB,
    },
  });

  const swappedMessage = buildPairwiseUserMessage({
    plan,
    direction: params.direction,
    slotA: {
      draft: params.draftB,
      telemetry: params.telemetryB,
      slopTriage: params.slopTriageB,
    },
    slotB: {
      draft: params.draftA,
      telemetry: params.telemetryA,
      slopTriage: params.slopTriageA,
    },
  });

  // Run (A, B) and (B, A) orderings in parallel with identical systemPrompt for KV cache reuse.
  const [forwardParsed, swappedParsed] = await Promise.all([
    completeWithTerminalTool<RawPairwisePassResponse>({
      llm: params.llm,
      tool: SUBMIT_PAIRWISE_REVIEW_TOOL,
      request: {
        role: "critic",
        provider: roleCfg.provider,
        model: roleCfg.model,
        reasoning: roleCfg.reasoning,
        systemPrompt,
        messages: [{ role: "user", content: forwardMessage }],
      },
    }),
    completeWithTerminalTool<RawPairwisePassResponse>({
      llm: params.llm,
      tool: SUBMIT_PAIRWISE_REVIEW_TOOL,
      request: {
        role: "critic",
        provider: roleCfg.provider,
        model: roleCfg.model,
        reasoning: roleCfg.reasoning,
        systemPrompt,
        messages: [{ role: "user", content: swappedMessage }],
      },
    }),
  ]);

  const forwardScoresA = normalizePillarScores(forwardParsed.scoresA);
  const forwardScoresB = normalizePillarScores(forwardParsed.scoresB);
  // In the swapped pass, canonical A was presented as Slot B and canonical B as Slot A.
  const swappedScoresA = normalizePillarScores(swappedParsed.scoresB);
  const swappedScoresB = normalizePillarScores(swappedParsed.scoresA);

  const forwardWinner = normalizeWinner(forwardParsed.winner, forwardScoresA, forwardScoresB);
  const swappedWinner = invertWinner(
    normalizeWinner(
      swappedParsed.winner,
      normalizePillarScores(swappedParsed.scoresA),
      normalizePillarScores(swappedParsed.scoresB),
    ),
  );
  const overall = combineWinners(forwardWinner, swappedWinner);
  const reconciledA = reconcilePillarScores(forwardScoresA, swappedScoresA);
  const reconciledB = reconcilePillarScores(forwardScoresB, swappedScoresB);

  const winner = overall.winner;
  const winningDraftText =
    winner === "A"
      ? params.draftA
      : winner === "B"
        ? params.draftB
        : `${params.draftA}\n${params.draftB}`;

  const forwardDefects = normalizeFindings(forwardParsed.remainingDefects, winningDraftText)
    .filter((f) => f.hasGroundedEvidence)
    .map((f) => f.finding);
  const swappedDefects = normalizeFindings(swappedParsed.remainingDefects, winningDraftText)
    .filter((f) => f.hasGroundedEvidence)
    .map((f) => f.finding);

  const candidateDefects: EditorialCritiqueFinding[] = [];
  if (winner === "tie") {
    candidateDefects.push(...forwardDefects, ...swappedDefects);
  } else {
    if (forwardWinner === winner) candidateDefects.push(...forwardDefects);
    if (swappedWinner === winner) candidateDefects.push(...swappedDefects);
  }
  const remainingDefects = deduplicateFindings(candidateDefects);

  const forwardLintWarnings = normalizeLintWarnings(forwardParsed.lintWarnings, winningDraftText);
  const swappedLintWarnings = normalizeLintWarnings(swappedParsed.lintWarnings, winningDraftText);
  const candidateLintWarnings: ReviewerLintWarning[] = [];
  if (winner === "tie") {
    candidateLintWarnings.push(...forwardLintWarnings, ...swappedLintWarnings);
  } else {
    if (forwardWinner === winner) candidateLintWarnings.push(...forwardLintWarnings);
    if (swappedWinner === winner) candidateLintWarnings.push(...swappedLintWarnings);
  }
  const lintWarnings = deduplicateLintWarnings(candidateLintWarnings, remainingDefects);

  const forwardRationale =
    typeof forwardParsed.rationale === "string" ? forwardParsed.rationale.trim() : "";
  const swappedRationale =
    typeof swappedParsed.rationale === "string" ? swappedParsed.rationale.trim() : "";

  let rationale: string;
  if (overall.contradicted) {
    const details = [
      forwardRationale ? `Pass 1: ${forwardRationale}` : "",
      swappedRationale ? `Pass 2: ${swappedRationale}` : "",
    ]
      .filter(Boolean)
      .join(" | ");
    rationale = details
      ? `Position-swapped passes contradicted each other (degraded to tie). ${details}`
      : "Position-swapped passes contradicted each other (degraded to tie).";
  } else if (!overall.agreed && forwardWinner !== winner && swappedRationale) {
    const details = [
      forwardRationale ? `Pass 1: ${forwardRationale}` : "",
      `Pass 2: ${swappedRationale}`,
    ]
      .filter(Boolean)
      .join(" | ");
    rationale = `Partial position-swapped agreement. ${details}`;
  } else if (forwardRationale) {
    rationale = forwardRationale;
  } else if (swappedRationale) {
    rationale = swappedRationale;
  } else {
    rationale =
      winner === "tie"
        ? "Both candidate drafts are evenly matched."
        : "The selected draft outperformed the alternative on blind pairwise review.";
  }

  const preferenceAttribution = mergePreferenceAttribution(
    normalizePreferenceAttribution(forwardParsed.preferenceAttribution, false),
    normalizePreferenceAttribution(swappedParsed.preferenceAttribution, true),
  );

  return {
    winner,
    positionSwappedAgreement: overall.agreed,
    scoresA: reconciledA.scores,
    scoresB: reconciledB.scores,
    averageA: reconciledA.average,
    averageB: reconciledB.average,
    rationale,
    remainingDefects,
    ...(lintWarnings.length > 0 ? { lintWarnings } : {}),
    ...(preferenceAttribution.length > 0 ? { preferenceAttribution } : {}),
  };
}

export async function renderShadowRubricForReviewer(repoRoot: string): Promise<string | null> {
  const entries = selectReviewerShadowChecks(await loadShadowRubric(repoRoot));
  return entries.length ? formatShadowRubricForReviewer(entries) : null;
}

export const SLOP_CRITERIA = {
  essay_preamble: "An essay-like preamble delays the payoff.",
  false_binary: "A contrast presents a false choice between compatible ideas.",
  ste_staccato: "Repeated short sentences produce a clipped, mechanical cadence.",
  jargon_before_payoff: "Unexplained terminology appears before the reader knows why it matters.",
  bolted_on_caveat: "A defensive qualification interrupts the paragraph's point.",
} satisfies Record<SlopTriageDefectKind, string>;

export async function classifyDraftSlop(
  draft: string,
  classify?: DraftClassifier,
): Promise<SlopTriageScores | undefined> {
  if (!classify) return undefined;
  const paragraphs = draft.trim().split(/\r?\n(?:[ \t]*\r?\n)+/);
  const defects = Object.keys(SLOP_CRITERIA) as SlopTriageDefectKind[];
  const questions = Object.fromEntries(paragraphs.flatMap((_, index) =>
    defects.map((defect) => [`${index}:${defect}`, {
      type: "bool" as const,
      instructions: `Check paragraph ${index + 1} for this defect.`,
      criteria: { true: SLOP_CRITERIA[defect], false: "The defect is absent." },
    }]),
  ));
  const answers = await classify({ paragraphs }, questions);
  if (!answers) return undefined;

  const scores: SlopTriageScores["scores"] = {};
  const flaggedParagraphs: NonNullable<SlopTriageScores["flaggedParagraphs"]> = [];
  for (const [index, paragraph] of paragraphs.entries()) {
    const labels: SlopTriageScores["scores"] = {};
    for (const defect of defects) {
      const answer = answers[`${index}:${defect}`];
      const score = answer?.type === "bool" ? answer.probability : undefined;
      if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
        return undefined;
      }
      scores[defect] = Math.max(scores[defect] ?? 0, score);
      if (score >= 0.25) labels[defect] = score;
    }
    if (Object.keys(labels).length) {
      flaggedParagraphs.push({ paragraphIndex: index + 1, labels, excerpt: paragraph.slice(0, 180) });
    }
  }
  return { scores, flaggedParagraphs };
}
