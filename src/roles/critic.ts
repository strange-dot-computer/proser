import path from "node:path";
import type {
  DocConfig,
  EditorialCritique,
  EditorialCritiqueCategory,
  EditorialCritiqueFinding,
  LlmClient,
  PairwiseMargin,
  PairwiseReviewResult,
  ProserConfig,
  ProseTelemetryReport,
  ReviewerPillar,
  ReviewerPillarScores,
  RubricTier,
  SlopTriageScores,
  SlopTriageDefectKind,
} from "../types.js";
import { resolveLayeredGuides, resolveRoleConfig } from "../workspace/config.js";
import type { DraftClassifier } from "./fork-drafter.js";
import { loadShadowRubric, renderShadowRubric, selectActiveShadowChecks } from "../workspace/shadow-rubric.js";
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

const VALID_MARGINS = new Set<PairwiseMargin>(["A++", "A+", "tie", "B+", "B++"]);

export interface EditorialCriticParams {
  repoRoot: string;
  docConfig: DocConfig;
  config: ProserConfig;
  llm: LlmClient;
  /** Optional in-memory draft to evaluate instead of reading docConfig.target from disk. */
  draft?: string;
  /** Optional editorial plan override; pass `null` to omit, or omit to load `docConfig.plan` when present. */
  plan?: string | null;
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
}

interface RawPairwisePassResponse {
  margin?: unknown;
  pillars?: Partial<Record<ReviewerPillar, unknown>>;
  rationale?: unknown;
  remainingDefects?: unknown;
}

function normalizeForQuoteMatch(text: string): string {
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

function isQuoteGroundedInDoc(quote: string, docContent: string): boolean {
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
  return 4;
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
  telemetry?: ProseTelemetryReport | null;
  slopTriage?: SlopTriageScores | null;
}): string {
  const sections: string[] = [];

  if (params.plan) {
    sections.push(`=== EDITORIAL PLAN / LOCKED INVARIANTS ===\n${params.plan}`);
  }
  if (params.telemetry) {
    sections.push(`=== DETERMINISTIC PROSE TELEMETRY ===\n${formatTelemetry(params.telemetry)}`);
  }
  if (params.slopTriage) {
    const formatted = formatSlopTriage(params.slopTriage);
    if (formatted) {
      sections.push(`=== SLOP TRIAGE SIGNALS ===\n${formatted}`);
    }
  }

  sections.push(`=== DRAFT ===\n${params.docContent}`);
  return sections.join("\n\n");
}

function formatPairwiseDraftBlock(
  label: "DRAFT A" | "DRAFT B",
  draft: string,
  telemetry?: ProseTelemetryReport | null,
  slopTriage?: SlopTriageScores | null,
): string {
  const parts: string[] = [`=== ${label} ===`, draft];
  if (telemetry) {
    parts.push(`[${label} TELEMETRY]\n${formatTelemetry(telemetry)}`);
  }
  if (slopTriage) {
    const formatted = formatSlopTriage(slopTriage);
    if (formatted) {
      parts.push(`[${label} SLOP TRIAGE]\n${formatted}`);
    }
  }
  return parts.join("\n\n");
}

function buildPairwiseUserMessage(params: {
  plan: string | null;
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
    sections.push(`=== EDITORIAL PLAN / LOCKED INVARIANTS ===\n${params.plan}`);
  }
  sections.push(
    formatPairwiseDraftBlock(
      "DRAFT A",
      params.slotA.draft,
      params.slotA.telemetry,
      params.slotA.slopTriage,
    ),
  );
  sections.push(
    formatPairwiseDraftBlock(
      "DRAFT B",
      params.slotB.draft,
      params.slotB.telemetry,
      params.slotB.slopTriage,
    ),
  );
  return sections.join("\n\n");
}

function normalizeMargin(value: unknown): PairwiseMargin {
  return typeof value === "string" && VALID_MARGINS.has(value as PairwiseMargin)
    ? (value as PairwiseMargin)
    : "tie";
}

function invertMargin(margin: PairwiseMargin): PairwiseMargin {
  switch (margin) {
    case "A++":
      return "B++";
    case "A+":
      return "B+";
    case "tie":
      return "tie";
    case "B+":
      return "A+";
    case "B++":
      return "A++";
  }
}

function marginToScore(margin: PairwiseMargin): number {
  switch (margin) {
    case "A++":
      return 2;
    case "A+":
      return 1;
    case "tie":
      return 0;
    case "B+":
      return -1;
    case "B++":
      return -2;
  }
}

function combineMargins(
  forward: PairwiseMargin,
  swappedCanonical: PairwiseMargin,
): { margin: PairwiseMargin; agreed: boolean; contradicted: boolean } {
  const s1 = marginToScore(forward);
  const s2 = marginToScore(swappedCanonical);

  // Order-flipping contradiction (e.g. model picked slot A in both orderings).
  if ((s1 > 0 && s2 < 0) || (s1 < 0 && s2 > 0)) {
    return { margin: "tie", agreed: false, contradicted: true };
  }

  if (s1 === 0 && s2 === 0) {
    return { margin: "tie", agreed: true, contradicted: false };
  }

  if (s1 > 0 && s2 > 0) {
    return {
      margin: s1 === 2 && s2 === 2 ? "A++" : "A+",
      agreed: true,
      contradicted: false,
    };
  }

  if (s1 < 0 && s2 < 0) {
    return {
      margin: s1 === -2 && s2 === -2 ? "B++" : "B+",
      agreed: true,
      contradicted: false,
    };
  }

  // One ordering saw a tie, the other saw a win: preserve mild directional edge but flag non-agreement.
  return {
    margin: s1 + s2 > 0 ? "A+" : "B+",
    agreed: false,
    contradicted: false,
  };
}

function marginToWinner(margin: PairwiseMargin): "A" | "B" | "tie" {
  if (margin === "A++" || margin === "A+") return "A";
  if (margin === "B++" || margin === "B+") return "B";
  return "tie";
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
      }),
      messages: [
        {
          role: "user",
          content: buildSingleDraftUserMessage({
            docContent,
            plan,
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
  });

  const forwardMessage = buildPairwiseUserMessage({
    plan,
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

  const forwardMargin = normalizeMargin(forwardParsed.margin);
  const swappedCanonicalMargin = invertMargin(normalizeMargin(swappedParsed.margin));
  const overall = combineMargins(forwardMargin, swappedCanonicalMargin);

  const pillars = {
    altitude: "tie" as PairwiseMargin,
    voice_anti_slop: "tie" as PairwiseMargin,
    grounding: "tie" as PairwiseMargin,
    concision: "tie" as PairwiseMargin,
  };

  for (const pillar of REVIEWER_PILLARS) {
    const fPillar = normalizeMargin(forwardParsed.pillars?.[pillar]);
    const sPillar = invertMargin(normalizeMargin(swappedParsed.pillars?.[pillar]));
    pillars[pillar] = combineMargins(fPillar, sPillar).margin;
  }

  const winner = marginToWinner(overall.margin);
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

  const forwardWinner = marginToWinner(forwardMargin);
  const swappedWinner = marginToWinner(swappedCanonicalMargin);

  const candidateDefects: EditorialCritiqueFinding[] = [];
  if (winner === "tie") {
    candidateDefects.push(...forwardDefects, ...swappedDefects);
  } else {
    if (forwardWinner === winner) candidateDefects.push(...forwardDefects);
    if (swappedWinner === winner) candidateDefects.push(...swappedDefects);
  }
  const remainingDefects = deduplicateFindings(candidateDefects);

  const forwardRationale =
    typeof forwardParsed.rationale === "string" ? forwardParsed.rationale.trim() : "";
  const swappedRationale =
    typeof swappedParsed.rationale === "string" ? swappedParsed.rationale.trim() : "";

  let rationale: string;
  if (overall.contradicted) {
    const details = [
      forwardRationale ? `Pass (A,B): ${forwardRationale}` : "",
      swappedRationale ? `Pass (B,A): ${swappedRationale}` : "",
    ]
      .filter(Boolean)
      .join(" | ");
    rationale = details
      ? `Position-swapped passes contradicted each other (degraded to tie). ${details}`
      : "Position-swapped passes contradicted each other (degraded to tie).";
  } else if (!overall.agreed && forwardWinner !== winner && swappedRationale) {
    const details = [
      forwardRationale ? `Pass (A,B): ${forwardRationale}` : "",
      `Pass (B,A): ${swappedRationale}`,
    ]
      .filter(Boolean)
      .join(" | ");
    rationale = `Partial position-swapped agreement (mild edge for Draft ${winner}). ${details}`;
  } else if (forwardRationale) {
    rationale = forwardRationale;
  } else if (swappedRationale) {
    rationale = swappedRationale;
  } else {
    rationale =
      winner === "tie"
        ? "Both candidate drafts are evenly matched."
        : `Draft ${winner} outperformed the alternative on blind pairwise review.`;
  }

  return {
    winner,
    margin: overall.margin,
    positionSwappedAgreement: overall.agreed,
    pillars,
    rationale,
    remainingDefects,
  };
}

export async function renderShadowRubricForReviewer(repoRoot: string): Promise<string | null> {
  const entries = selectActiveShadowChecks(await loadShadowRubric(repoRoot));
  return entries.length ? renderShadowRubric(entries) : null;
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
      type: "choice" as const,
      instructions: `Check paragraph ${index + 1} for this defect.`,
      criteria: { present: SLOP_CRITERIA[defect], absent: "The defect is absent." },
    }]),
  ));
  const answers = await classify({ paragraphs }, questions);
  if (!answers) return undefined;

  const scores: SlopTriageScores["scores"] = {};
  const flaggedParagraphs: NonNullable<SlopTriageScores["flaggedParagraphs"]> = [];
  for (const [index, paragraph] of paragraphs.entries()) {
    const labels: SlopTriageScores["scores"] = {};
    for (const defect of defects) {
      const score = answers[`${index}:${defect}`]?.probabilities.present;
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
