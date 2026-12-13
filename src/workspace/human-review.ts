import { readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { publishWriterDraft } from "../roles/writer.js";
import type { HumanReviewCandidate, HumanReviewRecord, ProserConfig } from "../types.js";
import { resolveDocEntry, resolveRepoPath } from "./config.js";
import { readTextIfExists, sha256, withDocLock, writeFileAtomic } from "./fs.js";
import { loadState } from "./state.js";

export interface ComparableRun {
  runDir: string;
  target: string;
  section: string | null;
  timestamp: string;
  ranked: HumanReviewCandidate[];
  appliedRank: number | null;
  judgeWinnerRank: number | null;
}

async function directories(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((item) => item.isDirectory()).map((item) => item.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function listRuns(repoRoot: string, onlySlug?: string): Promise<string[]> {
  const base = ".proser/runs";
  const basePath = path.join(repoRoot, base);
  const runsPath = await realpath(basePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (runsPath === null) return [];
  if (runsPath !== path.join(await realpath(repoRoot), base)) {
    throw new Error("Run directories cannot use symbolic links.");
  }
  const slugs = (await directories(runsPath)).filter((slug) => onlySlug === undefined || slug === onlySlug);
  return (await Promise.all(slugs.map(async (slug) =>
    (await directories(path.join(runsPath, slug))).map((run) => `${base}/${slug}/${run}`)))).flat();
}

async function resolveRun(repoRoot: string, runDir: string): Promise<string> {
  const root = await realpath(repoRoot);
  const relative = path.relative(path.resolve(repoRoot), path.resolve(repoRoot, runDir)).split(path.sep).join("/");
  if (!/^\.proser\/runs\/[^/]+\/[^/]+$/.test(relative)) throw new Error("Expected a directory under .proser/runs.");
  const resolved = await realpath(path.join(root, relative));
  if (resolved !== path.join(root, relative)) throw new Error("Run directories cannot use symbolic links.");
  return relative;
}

async function readRunFile(repoRoot: string, runDir: string, file: string): Promise<string | null> {
  const absolute = path.join(repoRoot, runDir, file);
  const root = await realpath(repoRoot);
  const resolved = await realpath(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (resolved === null) return null;
  if (resolved !== path.join(root, runDir, file)) throw new Error("Run files cannot use symbolic links.");
  return readTextIfExists(absolute);
}

export async function loadComparableRun(repoRoot: string, runDir: string): Promise<ComparableRun | null> {
  runDir = await resolveRun(repoRoot, runDir);
  const raw = await readRunFile(repoRoot, runDir, "review.json");
  if (!raw) return null;
  const data = JSON.parse(raw) as {
    target?: string;
    section?: string | null;
    timestamp?: string;
    ranked?: HumanReviewCandidate[];
    appliedCandidate?: number;
    selectedOverride?: { candidate?: number };
    pairwise?: { winner?: string } | null;
  };
  if (typeof data.target !== "string" || !Array.isArray(data.ranked)) return null;
  const ranked = data.ranked.filter((candidate) =>
    Number.isSafeInteger(candidate?.rank) && candidate.rank > 0 && candidate.file === `candidate-${candidate.rank}.md`)
    .sort((a, b) => a.rank - b.rank).slice(0, 3)
    .map(({ rank, file, model, source, average, angle }) => ({
      rank, file, model: model ?? null, source: source ?? null, average: average ?? null, angle: angle ?? null,
    }));
  if (ranked.length < 2 || new Set(ranked.map(({ rank }) => rank)).size !== ranked.length) return null;
  if (!(await Promise.all(ranked.map(({ file }) => readRunFile(repoRoot, runDir, file)))).every(Boolean)) return null;
  return {
    runDir,
    target: data.target,
    section: data.section ?? null,
    timestamp: data.timestamp ?? "",
    ranked,
    appliedRank: data.selectedOverride?.candidate ?? data.appliedCandidate ?? null,
    judgeWinnerRank: data.pairwise?.winner === "tie" ? null : ranked[0].rank,
  };
}

export async function findLatestComparableRun(repoRoot: string, slug?: string): Promise<ComparableRun | null> {
  const runs = await Promise.all((await listRuns(repoRoot, slug)).map((dir) => loadComparableRun(repoRoot, dir).catch(() => null)));
  return runs.filter((run) => run !== null).sort((a, b) => b.timestamp.localeCompare(a.timestamp) || b.runDir.localeCompare(a.runDir))[0] ?? null;
}

export async function resolveCompareTarget(cwd: string, inputPath?: string): Promise<{
  repoRoot: string;
  run: ComparableRun;
} | null> {
  const absolute = path.resolve(cwd, inputPath ?? ".");
  const parts = absolute.split(path.sep);
  const proserIndex = inputPath === undefined ? -1 : parts.lastIndexOf(".proser");
  const subpath = proserIndex < 0 ? [] : parts.slice(proserIndex + 1);
  const insideRuns = proserIndex >= 0 && (subpath.length === 0 || (subpath[0] === "runs" && subpath.length <= 3));
  let repoRoot = absolute;
  if (insideRuns) {
    for (let depth = 0; depth <= subpath.length; depth++) repoRoot = path.dirname(repoRoot);
  }

  let run: ComparableRun | null;
  if (insideRuns && subpath.length === 3) {
    run = await loadComparableRun(repoRoot, absolute);
  } else {
    if (insideRuns) {
      const expected = path.join(await realpath(repoRoot), ".proser", ...subpath);
      const resolved = await realpath(absolute).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (resolved === null) return null;
      if (resolved !== expected) throw new Error("Run directories cannot use symbolic links.");
    }
    run = await findLatestComparableRun(repoRoot, insideRuns ? subpath[1] : undefined);
  }
  return run ? { repoRoot, run } : null;
}

export async function readHumanReviewCandidate(repoRoot: string, runDir: string, candidate: HumanReviewCandidate): Promise<string | null> {
  if (!Number.isSafeInteger(candidate.rank) || candidate.rank <= 0 || candidate.file !== `candidate-${candidate.rank}.md`) {
    throw new Error("Invalid review candidate file.");
  }
  return readRunFile(repoRoot, await resolveRun(repoRoot, runDir), candidate.file);
}

async function readHumanReview(repoRoot: string, runDir: string): Promise<HumanReviewRecord | null> {
  const raw = await readRunFile(repoRoot, runDir, "human-review.json");
  if (!raw) return null;
  const record = JSON.parse(raw) as HumanReviewRecord;
  if (record?.runDir !== runDir || typeof record.target !== "string" || typeof record.feedback !== "string" ||
      typeof record.reviewedAt !== "string" || typeof record.appliedToDoc !== "boolean" ||
      !["A", "B", "C", "tie", "blend", "none"].includes(record.winner) ||
      !record.blindMapping || typeof record.blindMapping !== "object") {
    throw new Error(`Invalid human review in ${runDir}.`);
  }
  return record;
}

export async function loadHumanReview(repoRoot: string, runDir: string): Promise<HumanReviewRecord | null> {
  return readHumanReview(repoRoot, await resolveRun(repoRoot, runDir));
}

export async function listPendingHumanReviews(repoRoot: string): Promise<HumanReviewRecord[]> {
  const reviews = await Promise.all((await listRuns(repoRoot)).map((dir) => readHumanReview(repoRoot, dir).catch(() => null)));
  return reviews.filter((review): review is HumanReviewRecord => Boolean(review && !review.ingestedAt))
    .sort((a, b) => a.reviewedAt.localeCompare(b.reviewedAt));
}

async function saveHumanReview(repoRoot: string, record: HumanReviewRecord): Promise<void> {
  await writeFileAtomic(path.join(repoRoot, record.runDir, "human-review.json"), `${JSON.stringify(record, null, 2)}\n`);
}

export async function markHumanReviewIngested(
  repoRoot: string,
  runDir: string,
  ingest?: (review: HumanReviewRecord) => Promise<void>,
): Promise<HumanReviewRecord | null> {
  runDir = await resolveRun(repoRoot, runDir);
  return withDocLock(repoRoot, `human-review-${sha256(runDir)}`, async () => {
    const review = await readHumanReview(repoRoot, runDir);
    if (!review || review.ingestedAt) return null;
    await ingest?.(review);
    const updated = { ...review, ingestedAt: new Date().toISOString() };
    await saveHumanReview(repoRoot, updated);
    return updated;
  }, 5_000);
}

export class StaleHumanReviewDraftError extends Error {
  constructor() {
    super("The document changed since this run. Compare the drafts before applying.");
    this.name = "StaleHumanReviewDraftError";
  }
}

export async function applyHumanReviewDecision(params: {
  repoRoot: string;
  config: ProserConfig;
  runDir: string;
  winner: HumanReviewRecord["winner"];
  blindMapping: HumanReviewRecord["blindMapping"];
  feedback?: string;
  apply?: boolean;
  reviewedAt?: string;
}): Promise<HumanReviewRecord> {
  const { repoRoot, config, winner } = params;
  const run = await loadComparableRun(repoRoot, params.runDir);
  if (!run) throw new Error("The run has fewer than two available candidates.");
  const { runDir } = run;
  const blindMapping: HumanReviewRecord["blindMapping"] = {};
  for (const letter of ["A", "B", "C"] as const) {
    const supplied = params.blindMapping[letter];
    if (!supplied) continue;
    const actual = run.ranked.find((candidate) => candidate.rank === supplied.rank && candidate.file === supplied.file);
    if (!actual || Object.values(blindMapping).some((candidate) => candidate.rank === actual.rank)) {
      throw new Error("The blind mapping must identify distinct candidates from this run.");
    }
    blindMapping[letter] = actual;
  }
  if (Object.keys(blindMapping).length !== run.ranked.length) throw new Error("The blind mapping must include each compared candidate.");
  const winningCandidate = winner === "A" || winner === "B" || winner === "C" ? blindMapping[winner] : undefined;
  if ((winner === "A" || winner === "B" || winner === "C" || params.apply) && !winningCandidate) {
    throw new Error("Choose a candidate before applying a draft.");
  }

  return withDocLock(repoRoot, `human-review-${sha256(runDir)}`, async () => {
    const previous = await readHumanReview(repoRoot, runDir);
    if (previous) {
      if (previous.winner === winner && previous.feedback === (params.feedback ?? "") &&
          previous.winningCandidateRank === (winningCandidate?.rank ?? null) &&
          (previous.appliedToDoc || !params.apply)) return previous;
      throw new Error("This run already has a recorded human review.");
    }

    if (params.apply && winningCandidate) {
      const target = await resolveRepoPath(repoRoot, run.target);
      const { entry, slug } = resolveDocEntry(config, run.target);
      if (entry.target !== run.target || !/\.mdx?$/i.test(target) || target.startsWith(".proser/")) {
        throw new Error("The review target is no longer an eligible document.");
      }
      await withDocLock(repoRoot, slug, async () => {
        const selected = await readHumanReviewCandidate(repoRoot, runDir, winningCandidate);
        const currentRun = await loadComparableRun(repoRoot, runDir);
        const appliedRank = currentRun?.appliedRank;
        const [current, baseline, state] = await Promise.all([
          readTextIfExists(path.join(repoRoot, target)),
          typeof appliedRank === "number" && Number.isSafeInteger(appliedRank) && appliedRank > 0
            ? readRunFile(repoRoot, runDir, `candidate-${appliedRank}.md`) : null,
          loadState(repoRoot),
        ]);
        if (selected === null) throw new Error("The selected draft is missing.");
        if (current !== selected && (baseline === null || current !== baseline)) {
          throw new StaleHumanReviewDraftError();
        }
        const planContent = entry.plan
          ? await readTextIfExists(path.join(repoRoot, await resolveRepoPath(repoRoot, entry.plan)))
          : null;
        await publishWriterDraft({
          repoRoot, docSlug: slug, docConfig: entry, markdown: selected, planContent,
          turnCount: state.docs[slug]?.writerTurnCount ?? 1,
          consecutiveTonalRevisions: 0,
        });
      });
    }
    const winningCandidateRank = winningCandidate?.rank ?? null;
    const record: HumanReviewRecord = {
      runDir, target: run.target, section: run.section, winner, winningCandidateRank, blindMapping,
      reviewedAt: params.reviewedAt ?? new Date().toISOString(),
      appliedToDoc: params.apply === true,
      judgeWinnerRank: run.judgeWinnerRank,
      agreedWithJudge: winningCandidateRank === null || run.judgeWinnerRank === null ? null : winningCandidateRank === run.judgeWinnerRank,
      feedback: params.feedback ?? "",
    };
    await saveHumanReview(repoRoot, record);
    return record;
  }, 5_000);
}
