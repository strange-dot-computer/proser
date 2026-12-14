import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getProserStateDir, readTextIfExists, sha256, withDocLock, writeFileAtomic } from "../workspace/fs.js";
import type {
  CalibrationPair,
  CalibrationPairSet,
  ConsolidateCorpusOptions,
  ConsolidationResult,
  CorpusRepo,
  DynamicCriterion,
  EvalFixture,
  EvalSplit,
  ExtractedRecord,
  FixtureCritiqueTurn,
  LoadCalibrationPairsOptions,
  LoadEvalFixturesOptions,
  SlopPatternBank,
  SlopPatternEntry,
  TurnDepthBucket,
} from "./types.js";

const REPOS: readonly CorpusRepo[] = ["verdict", "Protorip", "PuddleDB"];
const DEFAULT_MIN_SLOP_OCCURRENCES = 3;
const MAX_SAMPLES_PER_PATTERN = 3;
const MAX_EXEMPLARS_PER_SURFACE = 5;
const FALLBACK_VOICE_EXEMPLAR =
  "State what the tool does in the first two sentences using plain verbs. Show one runnable example before explaining options, and keep paragraphs under four sentences.";

const repoSchema = z.enum(["verdict", "Protorip", "PuddleDB"]);
const splitSchema = z.enum(["dev", "holdout"]);
const trackSchema = z.enum(["A", "B"]);
const generalizabilitySchema = z.enum(["durable_taste", "project_specific", "one_off_fact"]);
const turnDepthSchema = z.enum(["early", "mid", "late"]);

const extractedRecordSchema = z.object({
  id: z.string().trim().min(1),
  repo: repoSchema,
  docPath: z.string().trim().min(1),
  surface: z.string().trim().min(1),
  rejectedExcerpt: z.string().min(1),
  userCritiqueVerbatim: z.string().min(1),
  acceptedExcerpt: z.string().min(1),
  failureTags: z.array(z.string().trim().min(1)),
  generalizability: generalizabilitySchema,
  tensionAxis: z.string().trim().min(1).optional(),
}).strict();

const calibrationPairSchema = z.object({
  id: z.string().trim().min(1),
  repo: repoSchema,
  docPath: z.string().trim().min(1),
  surface: z.string().trim().min(1),
  split: splitSchema,
  quoteHash: z.string().regex(/^[a-f0-9]{64}$/),
  rejectedExcerpt: z.string().min(1),
  acceptedExcerpt: z.string().min(1),
  userCritiqueVerbatim: z.string().min(1),
  failureTags: z.array(z.string().trim().min(1)),
  generalizability: generalizabilitySchema,
  tensionAxis: z.string().trim().min(1).optional(),
}).strict();

const calibrationPairSetSchema = z.object({
  version: z.literal(1),
  generatedAt: z.string().min(1),
  counts: z.object({
    total: z.number().int().nonnegative(),
    dev: z.number().int().nonnegative(),
    holdout: z.number().int().nonnegative(),
    byRepo: z.object({
      verdict: z.number().int().nonnegative(),
      Protorip: z.number().int().nonnegative(),
      PuddleDB: z.number().int().nonnegative(),
    }).strict(),
  }).strict(),
  pairs: z.array(calibrationPairSchema),
}).strict();

const slopPatternEntrySchema = z.object({
  tag: z.string().trim().min(1),
  count: z.number().int().positive(),
  repos: z.array(repoSchema).min(1),
  surfaces: z.array(z.string().trim().min(1)).min(1),
  sampleRejectedExcerpts: z.array(z.string().min(1)),
  sampleCritiques: z.array(z.string().min(1)),
  tensionAxes: z.array(z.string().trim().min(1)),
}).strict();

const slopPatternBankSchema = z.object({
  version: z.literal(1),
  generatedAt: z.string().min(1),
  minOccurrences: z.number().int().positive(),
  sourceSplit: z.literal("dev"),
  patterns: z.array(slopPatternEntrySchema),
}).strict();

const peerDocManifestSchema = z.object({
  path: z.string().trim().min(1),
  route: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1),
  headings: z.array(z.string().trim().min(1)),
  summary: z.string().trim().min(1),
}).strict();

const dynamicCriterionSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  description: z.string().trim().min(1),
  weight: z.number().positive(),
  passSignal: z.string().trim().min(1),
  failSignal: z.string().trim().min(1),
}).strict();

const fixtureCritiqueTurnSchema = z.object({
  turn: z.number().int().positive(),
  userCritiqueVerbatim: z.string().trim().min(1),
  targetFailureTags: z.array(z.string().trim().min(1)).min(1),
  expectedShift: z.string().trim().min(1),
  tensionAxis: z.string().trim().min(1).optional(),
  turnDepthBucket: turnDepthSchema.optional(),
}).strict();

const deterministicChecksSchema = z.object({
  maxWords: z.number().int().positive().optional(),
  minWords: z.number().int().positive().optional(),
  maxParagraphWords: z.number().int().positive().optional(),
  forbidEmDash: z.boolean().optional(),
  bannedPatterns: z.array(z.string().min(1)).optional(),
  coldOpenJargon: z.array(z.string().min(1)).optional(),
  requiredFacts: z.array(z.string().min(1)).optional(),
  forbiddenClaims: z.array(z.string().min(1)).optional(),
}).strict();

const trackAConfigSchema = z.object({
  prompt: z.string().trim().min(1),
  seedDoc: z.string().optional(),
  lockedInvariants: z.array(z.string().trim().min(1)),
}).strict();

const trackBConfigSchema = z.object({
  initialDraft: z.string().trim().min(1),
  critiqueTurns: z.array(fixtureCritiqueTurnSchema).min(1),
}).strict();

const evalFixtureSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Fixture id must be kebab-case"),
  title: z.string().trim().min(1),
  repo: repoSchema,
  docPath: z.string().trim().min(1),
  surface: z.string().trim().min(1),
  split: splitSchema,
  tracks: z.array(trackSchema).min(1),
  audience: z.string().trim().min(1),
  goal: z.string().trim().min(1),
  facts: z.array(z.string().trim().min(1)).min(1),
  peerDocs: z.array(peerDocManifestSchema),
  goldenExemplar: z.string().trim().min(1),
  dynamicCriteria: z.array(dynamicCriterionSchema).min(1),
  deterministicChecks: deterministicChecksSchema,
  trackA: trackAConfigSchema,
  trackB: trackBConfigSchema.optional(),
  referenceExcerpt: z.string().trim().min(1).optional(),
}).strict().superRefine((fixture, ctx) => {
  if (fixture.repo === "PuddleDB" && fixture.split !== "holdout") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Fixture "${fixture.id}" belongs to PuddleDB and must be in the holdout split.`,
      path: ["split"],
    });
  }
  if (fixture.tracks.includes("B") && !fixture.trackB) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Fixture "${fixture.id}" declares Track B but is missing trackB configuration.`,
      path: ["trackB"],
    });
  }
});

const splitManifestSchema = z.object({
  version: z.literal(1),
  splits: z.record(z.string(), splitSchema),
}).strict();

export function normalizeDocPath(docPath: string): string {
  return docPath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/");
}

function normalizeExcerpt(excerpt: string): string {
  return excerpt.replace(/\r\n/g, "\n").trim();
}

export function computeQuoteHash(rejectedExcerpt: string, acceptedExcerpt: string): string {
  return sha256(`${normalizeExcerpt(rejectedExcerpt)}\0${normalizeExcerpt(acceptedExcerpt)}`);
}

function docSplitKey(repo: CorpusRepo, docPath: string): string {
  return `${repo}::${normalizeDocPath(docPath)}`;
}

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

function slugify(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "general";
}

function assertValidRepoSplit(repo: CorpusRepo, split: EvalSplit, context: string): void {
  if (repo === "PuddleDB" && split !== "holdout") {
    throw new Error(`Invalid split assignment (${context}): PuddleDB must always be in the holdout split.`);
  }
}

export function assignEvalSplit(
  repo: CorpusRepo,
  docPath: string,
  existingSplits?: ReadonlyMap<string, EvalSplit>,
): EvalSplit {
  if (repo === "PuddleDB") {
    return "holdout";
  }
  const key = docSplitKey(repo, docPath);
  const existing = existingSplits?.get(key);
  if (existing) {
    return existing;
  }
  const digest = sha256(key);
  const bucket = Number.parseInt(digest.slice(0, 2), 16);
  // Protorip: 50% dev / 50% holdout; verdict: ~65% dev / ~35% holdout.
  const devThreshold = repo === "Protorip" ? 128 : 166;
  return bucket < devThreshold ? "dev" : "holdout";
}

function parseSplitOverrides(
  overrides: Readonly<Record<string, EvalSplit>> | undefined,
): Map<string, EvalSplit> {
  const parsed = new Map<string, EvalSplit>();
  if (!overrides) return parsed;
  for (const [rawKey, split] of Object.entries(overrides)) {
    const sep = rawKey.indexOf("::");
    if (sep <= 0) {
      throw new Error(`Invalid splitOverride key "${rawKey}": expected "<repo>::<docPath>".`);
    }
    const repo = repoSchema.parse(rawKey.slice(0, sep));
    const docPath = normalizeDocPath(rawKey.slice(sep + 2));
    assertValidRepoSplit(repo, split, rawKey);
    parsed.set(docSplitKey(repo, docPath), split);
  }
  return parsed;
}

function assertNoSplitLeakage(
  items: ReadonlyArray<{ id: string; repo: CorpusRepo; docPath: string; split: EvalSplit }>,
  label: string,
): void {
  const seen = new Map<string, EvalSplit>();
  for (const item of items) {
    assertValidRepoSplit(item.repo, item.split, `${label} "${item.id}"`);
    const key = docSplitKey(item.repo, item.docPath);
    const prev = seen.get(key);
    if (prev && prev !== item.split) {
      throw new Error(
        `Dev/Holdout split leakage detected in ${label}: "${key}" appears in both "${prev}" and "${item.split}".`,
      );
    }
    seen.set(key, item.split);
  }
}

async function readExtractedJsonl(repoRoot: string): Promise<ExtractedRecord[]> {
  const filePath = path.join(getProserStateDir(repoRoot), "evals", "corpus", "extracted.jsonl");
  const raw = await readTextIfExists(filePath);
  if (!raw) return [];
  const records: ExtractedRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    records.push(extractedRecordSchema.parse(JSON.parse(trimmed)));
  }
  return records;
}

function buildSlopPatternBank(
  devPairs: readonly CalibrationPair[],
  minOccurrences: number,
  generatedAt: string,
): SlopPatternBank {
  const groups = new Map<
    string,
    {
      count: number;
      repos: Set<CorpusRepo>;
      surfaces: Set<string>;
      rejected: string[];
      critiques: string[];
      axes: Set<string>;
    }
  >();

  for (const pair of devPairs) {
    for (const rawTag of pair.failureTags) {
      const tag = normalizeTag(rawTag);
      if (!tag) continue;
      let entry = groups.get(tag);
      if (!entry) {
        entry = {
          count: 0,
          repos: new Set(),
          surfaces: new Set(),
          rejected: [],
          critiques: [],
          axes: new Set(),
        };
        groups.set(tag, entry);
      }
      entry.count++;
      entry.repos.add(pair.repo);
      entry.surfaces.add(pair.surface);
      if (entry.rejected.length < MAX_SAMPLES_PER_PATTERN && !entry.rejected.includes(pair.rejectedExcerpt)) {
        entry.rejected.push(pair.rejectedExcerpt);
      }
      if (entry.critiques.length < MAX_SAMPLES_PER_PATTERN && !entry.critiques.includes(pair.userCritiqueVerbatim)) {
        entry.critiques.push(pair.userCritiqueVerbatim);
      }
      if (pair.tensionAxis) {
        entry.axes.add(pair.tensionAxis);
      }
    }
  }

  const patterns: SlopPatternEntry[] = [...groups.entries()]
    .filter(([, entry]) => entry.count >= minOccurrences)
    .sort(([tagA, a], [tagB, b]) => b.count - a.count || tagA.localeCompare(tagB))
    .map(([tag, entry]) => ({
      tag,
      count: entry.count,
      repos: [...entry.repos].sort(),
      surfaces: [...entry.surfaces].sort(),
      sampleRejectedExcerpts: entry.rejected,
      sampleCritiques: entry.critiques,
      tensionAxes: [...entry.axes].sort(),
    }));

  return {
    version: 1,
    generatedAt,
    minOccurrences,
    sourceSplit: "dev",
    patterns,
  };
}

function buildDevExemplarsBySurface(devPairs: readonly CalibrationPair[]): Map<string, CalibrationPair[]> {
  const bySurface = new Map<string, CalibrationPair[]>();
  const prioritized = [...devPairs].sort((a, b) => {
    const rank = (g: CalibrationPair["generalizability"]) =>
      g === "durable_taste" ? 0 : g === "project_specific" ? 1 : 2;
    return rank(a.generalizability) - rank(b.generalizability) || a.id.localeCompare(b.id);
  });

  for (const pair of prioritized) {
    const surfaceSlug = slugify(pair.surface);
    const list = bySurface.get(surfaceSlug) ?? [];
    const normalized = normalizeExcerpt(pair.acceptedExcerpt);
    if (
      list.length < MAX_EXEMPLARS_PER_SURFACE
      && !list.some((existing) => normalizeExcerpt(existing.acceptedExcerpt) === normalized)
    ) {
      list.push(pair);
      bySurface.set(surfaceSlug, list);
    }
  }
  return bySurface;
}

function formatExemplarMarkdown(surfaceSlug: string, pairs: readonly CalibrationPair[]): string {
  const lines: string[] = [
    `# Golden Voice Exemplars: ${surfaceSlug}`,
    "",
    "Source split: `dev` (approved passages extracted from historical editing sessions).",
    "",
  ];
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    lines.push(`## Exemplar ${i + 1} (${pair.repo} / ${pair.docPath})`);
    lines.push("");
    lines.push(normalizeExcerpt(pair.acceptedExcerpt));
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function turnDepthForIndex(index: number): TurnDepthBucket {
  if (index <= 1) return "early";
  if (index <= 3) return "mid";
  return "late";
}

function buildSynthesizedCriteria(surface: string, tags: readonly string[]): DynamicCriterion[] {
  const criteria: DynamicCriterion[] = [
    {
      id: "surface-altitude",
      name: "Surface Altitude",
      description: `Matches the reader's expected entry altitude for a ${surface} document without front-loading internals.`,
      weight: 2,
      passSignal: "Opens with the user's concrete problem or next action in plain language.",
      failSignal: "Opens with abstract architecture jargon or a broad industry preamble.",
    },
    {
      id: "voice-restraint",
      name: "Voice Restraint",
      description: "Maintains direct, grounded technical prose free of promotional contrasts or filler.",
      weight: 2,
      passSignal: "Uses concrete verbs and natural sentence rhythm without hype.",
      failSignal: "Relies on false binaries, enumerative throat-clearing, or formal-logic verbs.",
    },
  ];

  const primaryTag = tags[0];
  if (primaryTag) {
    criteria.push({
      id: `avoid-${slugify(primaryTag)}`,
      name: `Eliminate ${primaryTag}`,
      description: `Resolves the recurring "${primaryTag}" defect observed in historical edits for this document.`,
      weight: 3,
      passSignal: `No instances of ${primaryTag} remain in the revised passage.`,
      failSignal: `Repeats or reintroduces ${primaryTag} after critique.`,
    });
  }
  return criteria;
}

function synthesizeFixturesFromPairs(
  allPairs: readonly CalibrationPair[],
  devExemplarsBySurface: ReadonlyMap<string, readonly CalibrationPair[]>,
): EvalFixture[] {
  const byDoc = new Map<string, CalibrationPair[]>();
  for (const pair of allPairs) {
    const key = docSplitKey(pair.repo, pair.docPath);
    const list = byDoc.get(key) ?? [];
    list.push(pair);
    byDoc.set(key, list);
  }

  const anyDevExemplar =
    [...devExemplarsBySurface.values()][0]?.[0]?.acceptedExcerpt ?? FALLBACK_VOICE_EXEMPLAR;

  const usedIds = new Set<string>();
  const fixtures: EvalFixture[] = [];

  for (const [, group] of [...byDoc.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const first = group[0];
    const baseId = slugify(`${first.repo}-${path.basename(first.docPath, path.extname(first.docPath))}`);
    let id = baseId;
    if (usedIds.has(id)) {
      id = `${baseId}-${sha256(docSplitKey(first.repo, first.docPath)).slice(0, 6)}`;
    }
    usedIds.add(id);

    const surfaceSlug = slugify(first.surface);
    // Strict anti-leakage: goldenExemplar is drawn ONLY from dev exemplars, never from holdout pairs.
    const goldenExemplar =
      devExemplarsBySurface.get(surfaceSlug)?.[0]?.acceptedExcerpt ?? anyDevExemplar;

    const allTags = [...new Set(group.flatMap((p) => p.failureTags))];
    const critiqueTurns: FixtureCritiqueTurn[] = group.map((pair, index) => ({
      turn: index + 1,
      userCritiqueVerbatim: pair.userCritiqueVerbatim,
      targetFailureTags: pair.failureTags.length > 0 ? pair.failureTags : ["prose-quality"],
      expectedShift: `Revise passage to address: ${pair.userCritiqueVerbatim.trim()}`,
      ...(pair.tensionAxis ? { tensionAxis: pair.tensionAxis } : {}),
      turnDepthBucket: turnDepthForIndex(index),
    }));

    fixtures.push({
      version: 1,
      id,
      title: `${first.repo}: ${first.docPath}`,
      repo: first.repo,
      docPath: first.docPath,
      surface: first.surface,
      split: first.split,
      tracks: ["A", "B"],
      audience: `Developers reading ${first.docPath}`,
      goal: `Produce a clear, direct ${first.surface} section for ${first.docPath}.`,
      facts: [`Target document path: ${first.docPath}`, `Document surface: ${first.surface}`],
      peerDocs: [],
      goldenExemplar: normalizeExcerpt(goldenExemplar),
      dynamicCriteria: buildSynthesizedCriteria(first.surface, allTags),
      deterministicChecks: {
        forbidEmDash: true,
        maxParagraphWords: 90,
      },
      trackA: {
        prompt: `Write the ${first.surface} content for ${first.docPath} directly and concisely.`,
        lockedInvariants: [
          "Keep prose direct and grounded in verified facts.",
          "Omit Unicode em dashes.",
        ],
      },
      trackB: {
        initialDraft: normalizeExcerpt(first.rejectedExcerpt),
        critiqueTurns,
      },
      referenceExcerpt: normalizeExcerpt(group[group.length - 1].acceptedExcerpt),
    });
  }

  return fixtures;
}

export async function consolidateCorpusAssets(
  options: ConsolidateCorpusOptions,
): Promise<ConsolidationResult> {
  const minSlopOccurrences = options.minSlopOccurrences ?? DEFAULT_MIN_SLOP_OCCURRENCES;
  if (!Number.isInteger(minSlopOccurrences) || minSlopOccurrences < 1) {
    throw new Error(`minSlopOccurrences must be a positive integer, received ${minSlopOccurrences}.`);
  }

  const overrides = parseSplitOverrides(options.splitOverrides);
  const outputDir = options.outputDir ?? path.join(getProserStateDir(options.repoRoot), "evals", "corpus");

  return withDocLock(options.repoRoot, "eval-corpus-consolidation", async () => {
    const calibrationPairsPath = path.join(outputDir, "calibration-pairs.json");
    const slopPatternsPath = path.join(outputDir, "slop-patterns.json");
    const splitManifestPath = path.join(outputDir, "split-manifest.json");

    // Load previously consolidated pairs and split assignments so Tier M/L re-runs append cleanly.
    const existingSplits = new Map<string, EvalSplit>();
    const rawManifest = await readTextIfExists(splitManifestPath);
    if (rawManifest) {
      const parsedManifest = splitManifestSchema.parse(JSON.parse(rawManifest));
      for (const [key, split] of Object.entries(parsedManifest.splits)) {
        const sep = key.indexOf("::");
        if (sep > 0) {
          const repo = repoSchema.parse(key.slice(0, sep));
          assertValidRepoSplit(repo, split, `split-manifest ${key}`);
          existingSplits.set(docSplitKey(repo, key.slice(sep + 2)), split);
        }
      }
    }

    const existingPairs: CalibrationPair[] = [];
    const rawExistingPairs = await readTextIfExists(calibrationPairsPath);
    if (rawExistingPairs) {
      const parsed = calibrationPairSetSchema.parse(JSON.parse(rawExistingPairs));
      assertNoSplitLeakage(parsed.pairs, "existing calibration-pairs.json");
      for (const pair of parsed.pairs) {
        existingPairs.push(pair);
        existingSplits.set(docSplitKey(pair.repo, pair.docPath), pair.split);
      }
    }

    for (const [key, split] of overrides) {
      if (!existingSplits.has(key)) {
        existingSplits.set(key, split);
      }
    }

    const incoming = options.records
      ? options.records.map((record) => extractedRecordSchema.parse(record))
      : await readExtractedJsonl(options.repoRoot);

    const seenKeys = new Set<string>(
      existingPairs.map((pair) => `${pair.repo}::${normalizeDocPath(pair.docPath)}::${pair.quoteHash}`),
    );
    const usedIds = new Set<string>(existingPairs.map((pair) => pair.id));

    const allPairs: CalibrationPair[] = [...existingPairs];
    let deduplicatedCount = 0;
    let addedCount = 0;

    for (const record of incoming) {
      const normPath = normalizeDocPath(record.docPath);
      const quoteHash = computeQuoteHash(record.rejectedExcerpt, record.acceptedExcerpt);
      const dedupeKey = `${record.repo}::${normPath}::${quoteHash}`;
      if (seenKeys.has(dedupeKey)) {
        deduplicatedCount++;
        continue;
      }

      const split = assignEvalSplit(record.repo, normPath, existingSplits);
      assertValidRepoSplit(record.repo, split, `record "${record.id}"`);
      existingSplits.set(docSplitKey(record.repo, normPath), split);

      let id = record.id;
      if (usedIds.has(id)) {
        id = `${record.id}-${quoteHash.slice(0, 8)}`;
      }
      usedIds.add(id);
      seenKeys.add(dedupeKey);

      const failureTags = [...new Set(record.failureTags.map(normalizeTag).filter(Boolean))];
      const pair: CalibrationPair = {
        id,
        repo: record.repo,
        docPath: normPath,
        surface: record.surface.trim(),
        split,
        quoteHash,
        rejectedExcerpt: normalizeExcerpt(record.rejectedExcerpt),
        acceptedExcerpt: normalizeExcerpt(record.acceptedExcerpt),
        userCritiqueVerbatim: record.userCritiqueVerbatim,
        failureTags,
        generalizability: record.generalizability,
        ...(record.tensionAxis ? { tensionAxis: record.tensionAxis.trim() } : {}),
      };
      allPairs.push(pair);
      addedCount++;
    }

    assertNoSplitLeakage(allPairs, "consolidated calibration pairs");

    const generatedAt = new Date().toISOString();
    const byRepo: Record<CorpusRepo, number> = { verdict: 0, Protorip: 0, PuddleDB: 0 };
    let devCount = 0;
    let holdoutCount = 0;
    for (const pair of allPairs) {
      byRepo[pair.repo]++;
      if (pair.split === "dev") devCount++;
      else holdoutCount++;
    }

    const pairSet: CalibrationPairSet = {
      version: 1,
      generatedAt,
      counts: {
        total: allPairs.length,
        dev: devCount,
        holdout: holdoutCount,
        byRepo,
      },
      pairs: allPairs,
    };

    const devPairs = allPairs.filter((pair) => pair.split === "dev");
    const slopPatterns = buildSlopPatternBank(devPairs, minSlopOccurrences, generatedAt);
    const devExemplarsBySurface = buildDevExemplarsBySurface(devPairs);
    const fixtures = synthesizeFixturesFromPairs(allPairs, devExemplarsBySurface);

    // Persist split manifest, calibration pairs, slop patterns, exemplars, and fixtures atomically.
    const sortedSplits = Object.fromEntries(
      [...existingSplits.entries()].sort(([a], [b]) => a.localeCompare(b)),
    );
    await writeFileAtomic(
      splitManifestPath,
      `${JSON.stringify({ version: 1, splits: sortedSplits }, null, 2)}\n`,
    );
    await writeFileAtomic(calibrationPairsPath, `${JSON.stringify(pairSet, null, 2)}\n`);
    await writeFileAtomic(slopPatternsPath, `${JSON.stringify(slopPatterns, null, 2)}\n`);

    const exemplarPaths: string[] = [];
    for (const [surfaceSlug, surfacePairs] of [...devExemplarsBySurface.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const exemplarPath = path.join(outputDir, "exemplars", `${surfaceSlug}.md`);
      await writeFileAtomic(exemplarPath, formatExemplarMarkdown(surfaceSlug, surfacePairs));
      exemplarPaths.push(exemplarPath);
    }

    const fixturePaths: string[] = [];
    for (const fixture of fixtures) {
      const validated = evalFixtureSchema.parse(fixture);
      const fixturePath = path.join(outputDir, "fixtures", validated.id, "fixture.json");
      await writeFileAtomic(fixturePath, `${JSON.stringify(validated, null, 2)}\n`);
      fixturePaths.push(fixturePath);
    }

    return {
      outputDir,
      calibrationPairsPath,
      slopPatternsPath,
      exemplarPaths,
      fixturePaths,
      pairs: allPairs,
      slopPatterns,
      fixtures,
      deduplicatedCount,
      addedCount,
      splitCounts: {
        dev: devCount,
        holdout: holdoutCount,
      },
    };
  });
}

export async function loadCalibrationPairs(
  filePath: string,
  options: LoadCalibrationPairsOptions = {},
): Promise<CalibrationPair[]> {
  const raw = await readFile(filePath, "utf8");
  const parsedJson: unknown = JSON.parse(raw);
  const pairs: CalibrationPair[] = Array.isArray(parsedJson)
    ? z.array(calibrationPairSchema).parse(parsedJson)
    : calibrationPairSetSchema.parse(parsedJson).pairs;

  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  for (const pair of pairs) {
    if (seenIds.has(pair.id)) {
      throw new Error(`Duplicate calibration pair id "${pair.id}" in ${filePath}.`);
    }
    seenIds.add(pair.id);
    const dedupeKey = `${pair.repo}::${normalizeDocPath(pair.docPath)}::${pair.quoteHash}`;
    if (seenKeys.has(dedupeKey)) {
      throw new Error(`Duplicate calibration pair key "${dedupeKey}" in ${filePath}.`);
    }
    seenKeys.add(dedupeKey);
  }

  assertNoSplitLeakage(pairs, filePath);

  return pairs.filter((pair) => {
    if (options.split && pair.split !== options.split) return false;
    if (options.repo && pair.repo !== options.repo) return false;
    return true;
  });
}

export async function loadEvalFixtures(
  fixturesDir: string,
  options: LoadEvalFixturesOptions = {},
): Promise<EvalFixture[]> {
  const entries = await readdir(fixturesDir, { withFileTypes: true });
  const subdirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const loaded: EvalFixture[] = [];
  const seenIds = new Set<string>();

  for (const dirName of subdirs) {
    const fixturePath = path.join(fixturesDir, dirName, "fixture.json");
    const raw = await readTextIfExists(fixturePath);
    if (raw === null) continue;
    const fixture = evalFixtureSchema.parse(JSON.parse(raw));
    if (seenIds.has(fixture.id)) {
      throw new Error(`Duplicate eval fixture id "${fixture.id}" found at ${fixturePath}.`);
    }
    seenIds.add(fixture.id);
    loaded.push(fixture);
  }

  assertNoSplitLeakage(loaded, fixturesDir);

  const idFilter = options.ids ? new Set(options.ids) : undefined;
  return loaded.filter((fixture) => {
    if (options.split && fixture.split !== options.split) return false;
    if (options.repo && fixture.repo !== options.repo) return false;
    if (options.track && !fixture.tracks.includes(options.track)) return false;
    if (idFilter && !idFilter.has(fixture.id)) return false;
    return true;
  });
}

export async function loadSlopPatterns(filePath: string): Promise<SlopPatternBank> {
  const raw = await readFile(filePath, "utf8");
  return slopPatternBankSchema.parse(JSON.parse(raw));
}

export { REPOS as EVAL_CORPUS_REPOS };
