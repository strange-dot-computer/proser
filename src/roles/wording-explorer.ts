import { retrieveExemplars } from "../workspace/exemplars.js";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  extractSectionContext,
  extractSpanContext, extractBlockContext,
  extractPlanInvariants,
  isLeadSection,
  normalizeHeading,
  parseMarkdownSections,
} from "../markdown/sections.js";
import type {
  DocSurface,
  LlmClient,
  LlmToolDefinition,
  ProserConfig,
  ReviewerPillar,
  ReviewerPillarScores,
  RubricTier,
} from "../types.js";
import {
  resolveDocEntry,
  slugifyDoc,
  resolveLayeredGuides,
  resolveRoleConfig,
} from "../workspace/config.js";
import { readTextIfExists, writeFileAtomic, ensureProserStateDir } from "../workspace/fs.js";
import { renderShadowRubricForReviewer } from "./critic.js";
import {
  completeWithTerminalTool,
  SUBMIT_PAIRWISE_REVIEW_TOOL,
} from "./structured-output.js";

export type WordingOptionSource = "editorial_proposal" | "cold_challenger";

export interface ExploreWordingParams {
  repoRoot: string;
  config: ProserConfig;
  llm: LlmClient;
  goal: string;
  proposals?: string[];
  doc?: string;
  section?: string;
  span?: string;
  block?: string;
  angles?: string[];
  context?: string;
  surface?: DocSurface;
  count?: number;
  shuffle?: <T>(items: T[]) => T[];
}

export interface RankedWordingOption {
  rank: number;
  source: WordingOptionSource;
  angle: string;
  text: string;
  pillars: ReviewerPillarScores;
  average: number;
  tradeoff: string;
  notes: string[];
}

export interface ExploreWordingResult {
  exploreId: string;
  span?: string;
  goal: string;
  surface: DocSurface;
  doc?: string;
  section?: string;
  block?: string;
  ranked: RankedWordingOption[];
  closeCall: boolean;
  pairwiseRationale?: string;
  coldChallengerOutscoredEditorial: boolean;
  writerModel: string;
  reviewerModel: string;
}

interface CandidateOption {
  source: WordingOptionSource;
  angle: string;
  text: string;
}

interface RawGeneratedOptionsResponse {
  options?: Array<{ angle?: unknown; text?: unknown }>;
}

interface RawRankingResponse {
  rankings?: Array<{
    option?: unknown;
    pillars?: Partial<Record<ReviewerPillar, unknown>>;
    tradeoff?: unknown;
    notes?: unknown;
  }>;
}

interface RawPairwisePassResponse {
  winner?: unknown;
  scoresA?: Partial<Record<ReviewerPillar, unknown>>;
  scoresB?: Partial<Record<ReviewerPillar, unknown>>;
  rationale?: unknown;
}

const REVIEWER_PILLARS: readonly ReviewerPillar[] = [
  "altitude",
  "voice_anti_slop",
  "grounding",
  "concision",
] as const;

const SUBMIT_WORDING_OPTIONS_TOOL: LlmToolDefinition = {
  name: "submit_wording_options",
  description: "Return one independent wording option scoped to the requested passage.",
  parameters: {
    type: "object",
    properties: {
      options: {
        type: "array",
        minItems: 1,
        maxItems: 1,
        items: {
          type: "object",
          properties: {
            angle: {
              type: "string",
              description: "Short label naming the framing or structural angle.",
            },
            text: {
              type: "string",
              description: "The candidate passage text.",
            },
          },
          required: ["angle", "text"],
        },
      },
    },
    required: ["options"],
  },
};

const SUBMIT_WORDING_RANKING_TOOL: LlmToolDefinition = {
  name: "submit_wording_ranking",
  description: "Score and rank anonymized wording options from best to worst on the four editorial pillars.",
  parameters: {
    type: "object",
    properties: {
      rankings: {
        type: "array",
        items: {
          type: "object",
          properties: {
            option: {
              type: "number",
              description: "1-based option number from the anonymized list.",
            },
            pillars: {
              type: "object",
              properties: {
                altitude: { type: "number" },
                voice_anti_slop: { type: "number" },
                grounding: { type: "number" },
                concision: { type: "number" },
              },
              required: ["altitude", "voice_anti_slop", "grounding", "concision"],
            },
            tradeoff: {
              type: "string",
              description: "Concrete strength or tradeoff for this option.",
            },
            notes: {
              type: "array",
              items: { type: "string" },
              description: "Up to 2 concrete defect or tic notes on this option.",
            },
          },
          required: ["option", "pillars", "tradeoff"],
        },
      },
    },
    required: ["rankings"],
  },
};

function clampTier(value: unknown): RubricTier {
  if (typeof value !== "number" || !Number.isFinite(value)) return 3;
  const rounded = Math.round(value);
  if (rounded <= 1) return 1;
  if (rounded === 2) return 2;
  if (rounded === 3) return 3;
  if (rounded === 4) return 4;
  return 5;
}

function normalizePillars(raw?: Partial<Record<ReviewerPillar, unknown>>): ReviewerPillarScores {
  return {
    altitude: clampTier(raw?.altitude),
    voice_anti_slop: clampTier(raw?.voice_anti_slop),
    grounding: clampTier(raw?.grounding),
    concision: clampTier(raw?.concision),
  };
}

function averagePillars(pillars: ReviewerPillarScores): number {
  const sum = REVIEWER_PILLARS.reduce((acc, key) => acc + pillars[key], 0);
  return Math.round((sum / REVIEWER_PILLARS.length) * 100) / 100;
}

function fisherYatesShuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

function resolveInsideRepo(repoRoot: string, relPath: string): string | null {
  const absRoot = path.resolve(repoRoot);
  const absTarget = path.resolve(absRoot, relPath);
  if (absTarget !== absRoot && !absTarget.startsWith(`${absRoot}${path.sep}`)) {
    return null;
  }
  return absTarget;
}

function extractAnchoredExcerpt(markdown: string, section?: string): string {
  const trimmed = markdown.trim();
  if (!trimmed) return "";
  if (!section) {
    return trimmed.slice(0, 2_500);
  }
  const parsed = parseMarkdownSections(markdown);
  const ctx = extractSectionContext(markdown, section);
  if (!ctx.found) {
    return trimmed.slice(0, 2_500);
  }
  let currentSection = "";
  if (isLeadSection(section)) {
    currentSection = parsed.preamble.trim();
  } else {
    const norm = normalizeHeading(section);
    currentSection = parsed.sections.find((s) => s.normalizedHeading === norm)?.content.trim() ?? markdown.slice(ctx.before.length, markdown.length - ctx.after.length).trim();
  }
  const parts: string[] = [];
  if (ctx.before.trim()) {
    const tail = ctx.before.trim().slice(-800);
    parts.push(`### Preceding context\n${tail}`);
  }
  if (currentSection) {
    parts.push(`### Target section (${section})\n${currentSection.slice(0, 2_500)}`);
  }
  if (ctx.after.trim()) {
    const head = ctx.after.trim().slice(0, 800);
    parts.push(`### Following context\n${head}`);
  }
  return parts.join("\n\n");
}

function normalizePairwiseWinner(
  rawWinner: unknown,
  scoresA: ReviewerPillarScores,
  scoresB: ReviewerPillarScores,
): "A" | "B" | "tie" {
  if (typeof rawWinner === "string") {
    const norm = rawWinner.trim().toUpperCase();
    if (norm === "A") return "A";
    if (norm === "B") return "B";
    if (norm === "TIE") return "tie";
  }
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

function buildGeneratorSystemPrompt(
  surface: DocSurface,
  guides: {
    product: string | null;
    taste: string | null;
    writer: string | null;
    surface: string | null;
  },
  count: number,
  hasProposals: boolean,
): string {
  const sections = [
    `You are a technical writer generating one independent wording option for a "${surface}" passage.`,
    "Keep every option scoped strictly to the requested passage (tagline, heading, opening, or paragraph). Develop a distinct structure, rhythm, and entry angle. Do not write a full document unless asked.",
    "Omit Unicode em dashes everywhere.",
  ];
  if (hasProposals) {
    sections.push(
      "Existing draft proposals are supplied ONLY as clues to intended meaning. Do NOT lightly paraphrase them: produce meaningfully different angles, openings, and sentence structures that compete on merit.",
    );
  }
  if (guides.product) sections.push(`## Product context\n${guides.product}`);
  if (guides.surface) sections.push(`## Surface guide (${surface})\n${guides.surface}`);
  if (guides.writer) sections.push(`## Writing guidance\n${guides.writer}`);
  if (guides.taste) sections.push(`## Style and voice\n${guides.taste}`);
  sections.push(
    `Call \`submit_wording_options\` with exactly ${count} distinct options, each with a concise \`angle\` label and the candidate \`text\`.`,
  );
  return sections.join("\n\n");
}

function buildReviewerSystemPrompt(
  surface: DocSurface,
  guides: {
    product: string | null;
    taste: string | null;
    review: string | null;
    surface: string | null;
  },
  shadowRubric: string | null,
  mode: "ranking" | "pairwise",
): string {
  const sections = [
    `You are a sharp technical editor blindly evaluating candidate wording options for a "${surface}" passage.`,
    "Score strictly on four 1-to-5 integer pillars: `altitude` (reader calibration and directness), `voice_anti_slop` (natural peer voice without hype, slogans, or synthetic antithesis), `grounding` (concrete mechanism and factual fidelity), and `concision` (tight signal-to-noise ratio).",
    "Lower altitude and concision scores when a clause crams in secondary capabilities at the expense of focus or breathing room. Score grounding on claims the wording makes and facts the brief requires. Deliberate omissions that suit the reader or honor the editorial direction carry no grounding penalty.",
    "Do not reward length or defensive caveats. Omit Unicode em dashes everywhere.",
  ];
  if (guides.product) sections.push(`## Product context\n${guides.product}`);
  if (guides.surface) sections.push(`## Surface guide (${surface})\n${guides.surface}`);
  if (guides.taste) sections.push(`## Style and voice\n${guides.taste}`);
  if (guides.review) sections.push(`## Review criteria\n${guides.review}`);
  if (shadowRubric) sections.push(`## Author preferences\n${shadowRubric}`);

  if (mode === "ranking") {
    sections.push(
      "Rank all anonymized options from best to worst via `submit_wording_ranking`, providing integer 1-5 pillar scores, a concrete `tradeoff`, and up to 2 concrete defect/tic `notes` per option.",
    );
  } else {
    sections.push(
      "Compare Option A and Option B via `submit_pairwise_review`, scoring both on all four pillars and naming `winner` (`A`, `B`, or `tie`) with a brief concrete `rationale`.",
    );
  }
  return sections.join("\n\n");
}

export async function exploreWording(params: ExploreWordingParams): Promise<ExploreWordingResult> {
  const goal = params.goal.trim();
  if (!goal) {
    throw new Error("`goal` is required for explore_wording.");
  }

  const count = Math.min(3, Math.max(1, Math.round(params.count ?? 2)));
  const docParam = params.doc?.trim() || undefined;
  const sectionParam = params.section?.trim() || undefined;

  let resolvedTarget: string | undefined;
  let resolvedSurface: DocSurface = params.surface?.trim() || "guide";
  let docExcerpt: string | undefined;
  let planContent: string | undefined;

  if (params.block !== undefined && (!docParam || sectionParam || params.span !== undefined)) throw new Error("A block requires a document and cannot be combined with a section or span.");
  if (params.span !== undefined && (!docParam || sectionParam)) throw new Error("A span requires a document and cannot be combined with a section.");
  if (docParam) {
    const resolved = resolveDocEntry(params.config, docParam);
    resolvedTarget = resolved.entry.target;
    if (!params.surface?.trim()) {
      resolvedSurface = resolved.entry.surface;
    }
    const absDoc = resolveInsideRepo(params.repoRoot, resolved.entry.target);
    const absPlan = resolved.entry.plan ? resolveInsideRepo(params.repoRoot, resolved.entry.plan) : null;
    const [rawDoc, rawPlan] = await Promise.all([
      absDoc ? readTextIfExists(absDoc) : Promise.resolve(null),
      absPlan ? readTextIfExists(absPlan) : Promise.resolve(null),
    ]);
    if (params.block !== undefined) {
      const block = extractBlockContext(rawDoc ?? "", params.block);
      docExcerpt = ["Frozen preceding context:", block.before, "Target passage:", block.target, "Frozen following context:", block.after].join("\n");
    } else if (params.span !== undefined) {
      const span = extractSpanContext(rawDoc ?? "", params.span);
      if (!span.found) throw new Error("The span must match exactly once.");
      docExcerpt = [span.before, "Target passage:", span.target, span.after].join("\n");
    } else if (rawDoc) {
      const excerpt = extractAnchoredExcerpt(rawDoc, sectionParam);
      if (excerpt) docExcerpt = excerpt;
    }
    if (rawPlan?.trim()) {
      planContent = extractPlanInvariants(rawPlan)?.slice(0, 4_000);
    }
  }

  const [guides, shadowRubric] = await Promise.all([
    resolveLayeredGuides(params.repoRoot, params.config, resolvedSurface),
    renderShadowRubricForReviewer(params.repoRoot),
  ]);

  // Preserve every non-empty editorial proposal intact (deduplicated).
  const rawProposals: string[] = [];
  const seenTexts = new Set<string>();
  for (const raw of params.proposals ?? []) {
    if (typeof raw !== "string") continue;
    const text = raw.trim();
    if (!text || seenTexts.has(text)) continue;
    seenTexts.add(text);
    rawProposals.push(text);
  }
  const editorialProposals: CandidateOption[] = rawProposals.map((text, idx) => ({
    source: "editorial_proposal",
    angle: rawProposals.length === 1 ? "Editorial proposal" : `Editorial proposal ${idx + 1}`,
    text,
  }));

  const sharedContextBlocks: string[] = [`Goal: ${goal}`];
  const examples = await retrieveExemplars(params.repoRoot, resolvedSurface,
    [goal, sectionParam, docExcerpt, params.context].join("\n"), params.config.exemplars?.maxRetrieved);
  if (examples) sharedContextBlocks.push("Author-approved before/after exemplars:\n" + examples);
  if (resolvedTarget) {
    sharedContextBlocks.push(`Anchored document: ${resolvedTarget}${sectionParam ? ` (section: ${sectionParam})` : ""}`);
  }
  if (params.context?.trim()) {
    sharedContextBlocks.push(`Additional context:\n${params.context.trim()}`);
  }
  if (planContent) {
    sharedContextBlocks.push(`Bound editorial brief:\n${planContent}`);
  }
  if (docExcerpt) {
    sharedContextBlocks.push(`Surrounding document excerpt:\n${docExcerpt}`);
  }

  const writerRole = resolveRoleConfig(params.config, "writer");
  const criticRole = resolveRoleConfig(params.config, "critic");

  const incumbentClues = editorialProposals.length
    ? "Existing draft clues (do not paraphrase; generate genuinely different angles):\n" +
      editorialProposals.map((proposal, index) => `${index + 1}. ${proposal.text}`).join("\n")
    : undefined;

  const generated = await Promise.all(Array.from({ length: count }, (_, index) => {
    const clues = index === 0 ? incumbentClues : undefined;
    const angle = index === 0
      ? "Challenge incumbent wording against taste and reader altitude."
      : (params.angles?.[index - 1] ?? "Develop an independent framing.");
    return completeWithTerminalTool<RawGeneratedOptionsResponse>({
      llm: params.llm,
      tool: SUBMIT_WORDING_OPTIONS_TOOL,
      request: {
        role: "writer",
        provider: writerRole.provider,
        model: writerRole.model,
        reasoning: writerRole.reasoning,
        systemPrompt: buildGeneratorSystemPrompt(resolvedSurface, guides, 1, Boolean(clues)),
        messages: [{ role: "user", content: [...sharedContextBlocks, ...(clues ? [clues] : []), angle].join("\n\n") }],
      },
    });
  }));

  const coldChallengers: CandidateOption[] = [];
  for (const rawOption of generated.flatMap((result) => (result.options ?? []).slice(0, 1))) {
    if (coldChallengers.length >= count) break;
    const text = typeof rawOption?.text === "string" ? rawOption.text.trim() : "";
    if (!text || seenTexts.has(text)) continue;
    seenTexts.add(text);
    const angle =
      typeof rawOption?.angle === "string" && rawOption.angle.trim()
        ? rawOption.angle.trim()
        : `Cold angle ${coldChallengers.length + 1}`;
    coldChallengers.push({
      source: "cold_challenger",
      angle,
      text,
    });
  }

  const allCandidates: CandidateOption[] = [...editorialProposals, ...coldChallengers];
  if (allCandidates.length === 0) {
    throw new Error("explore_wording did not produce any candidate wording options.");
  }

  const shuffle = params.shuffle ?? fisherYatesShuffle;
  const anonymized = shuffle(allCandidates);

  const rankingUserContent = [
    ...sharedContextBlocks,
    "Anonymized candidate options:\n" +
      anonymized.map((cand, idx) => `Option ${idx + 1}:\n${cand.text}`).join("\n\n"),
  ].join("\n\n");

  const rankingResponse = await completeWithTerminalTool<RawRankingResponse>({
    llm: params.llm,
    tool: SUBMIT_WORDING_RANKING_TOOL,
    request: {
      role: "critic",
      provider: criticRole.provider,
      model: criticRole.model,
      reasoning: criticRole.reasoning,
      systemPrompt: buildReviewerSystemPrompt(resolvedSurface, guides, shadowRubric, "ranking"),
      messages: [{ role: "user", content: rankingUserContent }],
    },
  });

  const rankedEntries: Array<{
    cand: CandidateOption;
    pillars: ReviewerPillarScores;
    average: number;
    tradeoff: string;
    notes: string[];
  }> = [];
  const usedOptionIndexes = new Set<number>();

  for (const item of rankingResponse.rankings ?? []) {
    const optNum = typeof item?.option === "number" ? Math.round(item.option) : -1;
    const idx = optNum - 1;
    if (idx < 0 || idx >= anonymized.length || usedOptionIndexes.has(idx)) continue;
    usedOptionIndexes.add(idx);
    const pillars = normalizePillars(item.pillars);
    const tradeoff =
      typeof item.tradeoff === "string" && item.tradeoff.trim()
        ? item.tradeoff.trim()
        : "No tradeoff noted.";
    const notes = Array.isArray(item.notes)
      ? item.notes
          .filter((n): n is string => typeof n === "string" && n.trim().length > 0)
          .map((n) => n.trim())
          .slice(0, 2)
      : [];
    rankedEntries.push({
      cand: anonymized[idx]!,
      pillars,
      average: averagePillars(pillars),
      tradeoff,
      notes,
    });
  }

  // Append any candidate omitted by the ranker so nothing is silently dropped.
  for (let idx = 0; idx < anonymized.length; idx++) {
    if (usedOptionIndexes.has(idx)) continue;
    const pillars = normalizePillars();
    rankedEntries.push({
      cand: anonymized[idx]!,
      pillars,
      average: averagePillars(pillars),
      tradeoff: "Not scored in ranking pass.",
      notes: [],
    });
  }

  let closeCall = false;
  let pairwiseRationale: string | undefined;

  if (rankedEntries.length >= 2) {
    const first = rankedEntries[0]!;
    const second = rankedEntries[1]!;
    const pairwiseSystemPrompt = buildReviewerSystemPrompt(
      resolvedSurface,
      guides,
      shadowRubric,
      "pairwise",
    );
    const forwardContent = [
      ...sharedContextBlocks,
      `Option A:\n${first.cand.text}`,
      `Option B:\n${second.cand.text}`,
    ].join("\n\n");
    const swappedContent = [
      ...sharedContextBlocks,
      `Option A:\n${second.cand.text}`,
      `Option B:\n${first.cand.text}`,
    ].join("\n\n");

    const [forwardPass, swappedPass] = await Promise.all([
      completeWithTerminalTool<RawPairwisePassResponse>({
        llm: params.llm,
        tool: SUBMIT_PAIRWISE_REVIEW_TOOL,
        request: {
          role: "critic",
          provider: criticRole.provider,
          model: criticRole.model,
          reasoning: criticRole.reasoning,
          systemPrompt: pairwiseSystemPrompt,
          messages: [{ role: "user", content: forwardContent }],
        },
      }),
      completeWithTerminalTool<RawPairwisePassResponse>({
        llm: params.llm,
        tool: SUBMIT_PAIRWISE_REVIEW_TOOL,
        request: {
          role: "critic",
          provider: criticRole.provider,
          model: criticRole.model,
          reasoning: criticRole.reasoning,
          systemPrompt: pairwiseSystemPrompt,
          messages: [{ role: "user", content: swappedContent }],
        },
      }),
    ]);

    const fwdScoresA = normalizePillars(forwardPass.scoresA);
    const fwdScoresB = normalizePillars(forwardPass.scoresB);
    const swpScoresA = normalizePillars(swappedPass.scoresA);
    const swpScoresB = normalizePillars(swappedPass.scoresB);
    const fwdWinner = normalizePairwiseWinner(forwardPass.winner, fwdScoresA, fwdScoresB);
    const swpWinner = invertWinner(
      normalizePairwiseWinner(swappedPass.winner, swpScoresA, swpScoresB),
    );

    const avgFinalistPillars = (a: ReviewerPillarScores, b: ReviewerPillarScores): ReviewerPillarScores => ({
      altitude: clampTier((a.altitude + b.altitude) / 2),
      voice_anti_slop: clampTier((a.voice_anti_slop + b.voice_anti_slop) / 2),
      grounding: clampTier((a.grounding + b.grounding) / 2),
      concision: clampTier((a.concision + b.concision) / 2),
    });

    const fwdRationale =
      typeof forwardPass.rationale === "string" ? forwardPass.rationale.trim() : "";
    const swpRationale =
      typeof swappedPass.rationale === "string" ? swappedPass.rationale.trim() : "";

    if (fwdWinner !== swpWinner) {
      closeCall = true;
      const joined = [
        fwdRationale ? `Pass 1: ${fwdRationale}` : "",
        swpRationale ? `Pass 2: ${swpRationale}` : "",
      ]
        .filter(Boolean)
        .join(" | ");
      pairwiseRationale = joined
        ? `Position-swapped finalist check disagreed [close call]. ${joined}`
        : "Position-swapped finalist check disagreed [close call].";
    } else {
      first.pillars = avgFinalistPillars(fwdScoresA, swpScoresB);
      first.average = averagePillars(first.pillars);
      second.pillars = avgFinalistPillars(fwdScoresB, swpScoresA);
      second.average = averagePillars(second.pillars);
      if (fwdWinner === "B") {
        [rankedEntries[0], rankedEntries[1]] = [rankedEntries[1]!, rankedEntries[0]!];
      } else if (fwdWinner === "tie") {
        closeCall = true;
      }
      pairwiseRationale = fwdRationale || swpRationale || undefined;
    }
  }

  const ranked: RankedWordingOption[] = rankedEntries.map((entry, idx) => ({
    rank: idx + 1,
    source: entry.cand.source,
    angle: entry.cand.angle,
    text: entry.cand.text,
    pillars: entry.pillars,
    average: entry.average,
    tradeoff: entry.tradeoff,
    notes: entry.notes,
  }));

  const firstColdIdx = ranked.findIndex((o) => o.source === "cold_challenger");
  const firstEditorialIdx = ranked.findIndex((o) => o.source === "editorial_proposal");
  const coldChallengerOutscoredEditorial =
    editorialProposals.length > 0 &&
    firstColdIdx >= 0 &&
    firstEditorialIdx >= 0 &&
    firstColdIdx < firstEditorialIdx;

  const result: ExploreWordingResult = {
    exploreId: randomUUID(),
    span: params.span,
    goal,
    surface: resolvedSurface,
    ...(resolvedTarget ? { doc: resolvedTarget } : {}),
    ...(sectionParam ? { section: sectionParam } : {}),
    ...(params.block !== undefined ? { block: params.block } : {}),
    ranked,
    closeCall,
    ...(pairwiseRationale ? { pairwiseRationale } : {}),
    coldChallengerOutscoredEditorial,
    writerModel: `${writerRole.provider}/${writerRole.model}`,
    reviewerModel: `${criticRole.provider}/${criticRole.model}`,
  };
  const root = await explorationRoot(params.repoRoot);
  const slug = resolvedTarget ? resolveDocEntry(params.config, resolvedTarget).slug : "unanchored";
  const folder = path.join(root, explorationFolder(slug));
  await mkdir(folder, { recursive: true });
  if (await realpath(folder) !== folder) throw new Error("Unsafe exploration directory.");
  await writeFileAtomic(path.join(folder, result.exploreId + ".json"), JSON.stringify({ ...result, id: result.exploreId, timestamp: new Date().toISOString() }));
  return result;
}

async function explorationRoot(repoRoot: string): Promise<string> {
  const root = path.join(await realpath(repoRoot), ".proser/state/explorations");
  for (const parent of [path.dirname(path.dirname(root)), path.dirname(root)]) {
    const actual = await realpath(parent).catch(() => parent);
    if (actual !== parent) throw new Error("Unsafe exploration parent.");
  }
  await ensureProserStateDir(repoRoot);
  await mkdir(root, { recursive: true });
  if (await realpath(root) !== root) throw new Error("Unsafe exploration root.");
  return root;
}

function explorationFolder(slug: string): string {
  return /^[a-zA-Z0-9_-]+$/.test(slug) ? slug : encodeURIComponent(slug).replace(/\./g, "%2E");
}

async function loadExplorationFile(root: string, folder: string, id: string, doc: string): Promise<ExploreWordingResult | undefined> {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return undefined;
  try {
    const candidate = path.join(root, folder, id + ".json");
    if (!(await lstat(candidate)).isFile() || await realpath(candidate) !== candidate) return undefined;
    const data = JSON.parse(await readTextIfExists(candidate) ?? "null");
    if (data?.id === id &&
        (data.doc === undefined || (typeof data.doc === "string" && data.doc === doc)) &&
        Array.isArray(data.ranked) &&
        data.ranked.every((option: unknown) => {
          if (!option || typeof option !== "object") return false;
          const { rank, text } = option as { rank?: unknown; text?: unknown };
          return typeof rank === "number" && Number.isFinite(rank) && typeof text === "string";
        })) return data;
  } catch { return undefined; }
}

export async function loadExploration(repoRoot: string, id: string, doc: string): Promise<ExploreWordingResult | undefined> {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return undefined;
  try {
    const root = path.join(await realpath(repoRoot), ".proser/state/explorations");
    if (await realpath(root) !== root) return undefined;
    for (const folder of await readdir(root, { withFileTypes: true })) {
      if (!folder.isDirectory()) continue;
      const result = await loadExplorationFile(root, folder.name, id, doc);
      if (result) return result;
    }
  } catch { return undefined; }
}

export async function resolveExploreRef(repoRoot: string, doc: string, ref: string): Promise<string> {
  const match = /^explore:([a-zA-Z0-9_-]+):([1-9]\d*)$/.exec(ref);
  const result = match && await loadExploration(repoRoot, match[1], doc);
  const option = result && result.ranked.find(option => option.rank === Number(match![2]));
  if (!option || typeof option.text !== "string") throw new Error("Invalid exploration reference: " + ref);
  return option.text;
}


export async function matchesExploredText(repoRoot: string, doc: string, text: string, slug = slugifyDoc(doc)): Promise<boolean> {
  try {
    const root = path.join(await realpath(repoRoot), ".proser/state/explorations");
    if (await realpath(root) !== root) return false;
    for (const folder of new Set([explorationFolder(slug), "unanchored"])) {
      const directory = path.join(root, folder);
      if (await realpath(directory).catch(() => "") !== directory) continue;
      for (const file of await readdir(directory, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith(".json")) continue;
        const result = await loadExplorationFile(root, folder, file.name.slice(0, -5), doc);
        if (result?.ranked.some(option => option.text === text)) return true;
      }
    }
  } catch { return false; }
  return false;
}
