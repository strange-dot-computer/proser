import { readdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { HumanReviewAnnotation, HumanReviewCandidate, HumanReviewRecord, HumanReviewRound, HumanReviewVerdict } from "../types.js";
import { getProserStateDir, readTextIfExists, sha256, withDocLock, writeFileAtomic } from "./fs.js";

export interface ComparableRun {
  runDir: string;
  target: string;
  section: string | null;
  span?: string | null;
  block?: string | null;
  timestamp: string;
  ranked: HumanReviewCandidate[];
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

const runsPathFromRoot = `${getProserStateDir(".").split(path.sep).join("/")}/runs`;

async function listRuns(repoRoot: string, onlySlug?: string): Promise<string[]> {
  const basePath = path.join(repoRoot, runsPathFromRoot);
  const runsPath = await realpath(basePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (runsPath === null) return [];
  if (runsPath !== path.join(await realpath(repoRoot), runsPathFromRoot)) {
    throw new Error("Run directories cannot use symbolic links.");
  }
  const slugs = (await directories(runsPath)).filter((slug) => onlySlug === undefined || slug === onlySlug);
  return (await Promise.all(slugs.map(async (slug) =>
    (await directories(path.join(runsPath, slug))).map((run) => `${runsPathFromRoot}/${slug}/${run}`)))).flat();
}

async function resolveRun(repoRoot: string, runDir: string): Promise<string> {
  const root = await realpath(repoRoot);
  const relative = path.relative(path.resolve(repoRoot), path.resolve(repoRoot, runDir)).split(path.sep).join("/");
  const prefix = `${runsPathFromRoot}/`;
  if (!relative.startsWith(prefix) || relative.slice(prefix.length).split("/").length !== 2) {
    throw new Error(`Expected a directory under ${runsPathFromRoot}.`);
  }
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
    span?: string | null;
    block?: string | null;
    timestamp?: string;
    ranked?: HumanReviewCandidate[];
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
    span: data.span ?? null,
    block: data.block ?? null,
    timestamp: data.timestamp ?? "",
    ranked,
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
  const proserIndex = parts.lastIndexOf(".proser");
  const subpath = proserIndex < 0 ? [] : parts.slice(proserIndex + 1);
  const insideRuns = proserIndex >= 0 && (
    subpath.length === 0 ||
    (subpath[0] === "state" && (subpath.length === 1 || (subpath[1] === "runs" && subpath.length <= 4)))
  );
  let repoRoot = absolute;
  if (insideRuns) {
    for (let depth = 0; depth <= subpath.length; depth++) repoRoot = path.dirname(repoRoot);
  }

  let run: ComparableRun | null;
  if (insideRuns && subpath.length === 4) {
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
    run = await findLatestComparableRun(repoRoot, insideRuns ? subpath[2] : undefined);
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
      !record.blindMapping || typeof record.blindMapping !== "object" ||
      (record.annotations !== undefined && !Array.isArray(record.annotations)) ||
      (record.followUpRounds !== undefined && !Array.isArray(record.followUpRounds)) ||
      (record.followUpSkipped !== undefined && record.followUpSkipped !== true)) {
    throw new Error(`Invalid human review in ${runDir}.`);
  }
  return record;
}

export async function loadHumanReview(repoRoot: string, runDir: string): Promise<HumanReviewRecord | null> {
  return readHumanReview(repoRoot, await resolveRun(repoRoot, runDir));
}

export async function listPendingHumanReviews(repoRoot: string): Promise<HumanReviewRecord[]> {
  const reviews = await Promise.all((await listRuns(repoRoot)).map((dir) => readHumanReview(repoRoot, dir).catch(() => null)));
  return reviews.filter((review): review is HumanReviewRecord => Boolean(review && pendingReviewRounds(review).length))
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
    if (!review || !pendingReviewRounds(review).length) return null;
    await ingest?.(review);
    const ingestedAt = new Date().toISOString();
    const updated = {
      ...review, ingestedAt: review.ingestedAt ?? ingestedAt,
      ...(review.followUpRounds ? {
        followUpRounds: review.followUpRounds.map((round) => ({ ...round, ingestedAt: round.ingestedAt ?? ingestedAt })),
      } : {}),
    };
    await saveHumanReview(repoRoot, updated);
    return updated;
  }, 5_000);
}

export function pendingReviewRounds(review: HumanReviewRecord) {
  return [review, ...(review.followUpRounds ?? [])]
    .map((round, index) => ({ round, index }))
    .filter(({ round }) => !round.ingestedAt);
}

export function describeReviewRound(round: HumanReviewRecord | HumanReviewRound, candidateDrafts?: Partial<Record<"A" | "B" | "C", string | null>>): string {
  const mapping: HumanReviewRecord["blindMapping"] = round.blindMapping;
  const winner = round.winner === "tie" || round.winner === "blend" || round.winner === "none"
    ? undefined : mapping[round.winner];
  const others = Object.values(round.blindMapping).filter((candidate) => candidate.rank !== winner?.rank);
  const verdict = winner && others.length
    ? `Candidate ${winner.rank} beat ${others.map(({ rank }) => `Candidate ${rank}`).join(" and ")}`
    : round.winner === "tie" ? "Tie" : round.winner === "none" ? "No overall winner selected (neither full candidate endorsed; synthesize from feedback and annotations)" : round.winner;
  return [
    `Verdict: ${verdict}`,
    "Review scope (non-exhaustive):",
    ...Object.keys(mapping).map((letter) => {
      const annotations = (round.annotations ?? []).filter((a) => a.option === letter);
      const ranges = annotations.map((a) => `${a.startLine}-${a.endLine}`).join(", ") || "none";
      const draft = candidateDrafts?.[letter as "A" | "B" | "C"];
      if (draft == null) return `Option ${letter} annotated lines: ${ranges}`;
      const lines = draft.split(/\r?\n/);
      const sections = lines.flatMap ( (line, index) => /^##\s+/.test(line) ? [{ title: line.replace(/^##\s+/, ""), start: index + 1 }] : [] );
      const annotated = sections.filter((section, index) => annotations.some((a) => a.endLine >= section.start && a.startLine < (sections[index + 1]?.start ?? Infinity)));
      const untouched = sections.filter((section) => !annotated.includes(section));
      return `Option ${letter} annotated lines: ${ranges}; annotated H2 sections: ${annotated.map((x) => x.title).join(", ") || "none"}; unannotated H2 sections: ${untouched.map((x) => x.title).join(", ") || "none"}`;
    }),
    "Human review comments are non-exhaustive; silence on unannotated lines or later sections is not approval.",
    ...Object.entries(round.blindMapping).map(([letter, candidate]) => `Option ${letter}: Candidate ${candidate.rank}`),
    ...(round.feedback ? ["Author feedback (verbatim):", round.feedback] : []),
    ...(round.annotations?.length ? ["Annotations", ...round.annotations.map((annotation) =>
      `Option ${annotation.option} (Candidate ${mapping[annotation.option]?.rank ?? "unknown"}) lines ${annotation.startLine}–${annotation.endLine}\nQuote:\n${annotation.quote}\nNote:\n${annotation.note}`)] : []),
  ].join("\n");
}

export function reviewExcerpt(markdown: string, startLine: number, endLine: number): string {
  return markdown.split(/\r?\n/).slice(startLine - 1, endLine).join("\n");
}

export function followUpCandidates(run: ComparableRun, review: HumanReviewRecord): [HumanReviewCandidate, HumanReviewCandidate] | undefined {
  const next = run.ranked[2];
  const finalist = run.ranked.slice(0, 2).find((candidate) =>
    candidate.rank === (review.winningCandidateRank ?? run.ranked[0].rank));
  if (!next || !finalist || review.followUpRounds?.length || review.followUpSkipped || review.blindMapping.C ||
      (review.winner !== "A" && review.winner !== "B" && review.winner !== "tie")) return undefined;
  return [finalist, next];
}

export async function skipHumanReviewFollowUp(repoRoot: string, run: ComparableRun): Promise<HumanReviewRecord> {
  const runDir = await resolveRun(repoRoot, run.runDir);
  return withDocLock(repoRoot, `human-review-${sha256(runDir)}`, async () => {
    const previous = await readHumanReview(repoRoot, runDir);
    if (previous?.followUpSkipped || previous?.followUpRounds?.length) return previous;
    if (!previous || !followUpCandidates(run, previous)) throw new Error("This comparison round is unavailable.");
    const record = { ...previous, followUpSkipped: true } as const;
    await saveHumanReview(repoRoot, record);
    return record;
  }, 5_000);
}

export async function saveHumanReviewRound(params: {
  repoRoot: string;
  runDir: string;
  winner: HumanReviewVerdict;
  blindMapping: HumanReviewRound["blindMapping"];
  feedback: string;
  annotations: HumanReviewAnnotation[];
  followUp?: boolean;
}): Promise<HumanReviewRecord> {
  const { repoRoot, winner, feedback } = params;
  if (winner !== "A" && winner !== "B" && winner !== "tie" && winner !== "none") throw new Error("Choose A, B, or No winner.");
  const run = await loadComparableRun(repoRoot, params.runDir);
  if (!run) throw new Error("The run has fewer than two available candidates.");
  const { runDir } = run;
  return withDocLock(repoRoot, `human-review-${sha256(runDir)}`, async () => {
    const previous = await readHumanReview(repoRoot, runDir);
    const pair = params.followUp
      ? previous && followUpCandidates(run, previous)
      : !previous && run.ranked.slice(0, 2);
    if (!pair) throw new Error("This comparison round is unavailable.");
    const find = (option: "A" | "B") => pair.find((candidate) => candidate.rank === params.blindMapping[option]?.rank);
    const a = find("A");
    const b = find("B");
    if (!a || !b || a === b) throw new Error("The blind mapping must identify the two candidates in this round.");
    const blindMapping = { A: a, B: b };
    const drafts = {
      A: await readHumanReviewCandidate(repoRoot, runDir, a),
      B: await readHumanReviewCandidate(repoRoot, runDir, b),
    };
    const seen = new Set<string>();
    const annotations = params.annotations.map((annotation) => {
      const draft = drafts[annotation.option];
      if (!draft || !annotation.id || seen.has(annotation.id) || !annotation.note.trim() ||
          !Number.isSafeInteger(annotation.startLine) || !Number.isSafeInteger(annotation.endLine) ||
          annotation.startLine < 1 || annotation.endLine < annotation.startLine ||
          annotation.endLine > draft.split(/\r?\n/).length) throw new Error("Invalid review annotation.");
      seen.add(annotation.id);
      return { ...annotation, quote: reviewExcerpt(draft, annotation.startLine, annotation.endLine) };
    });
    const judgeWinnerRank = params.followUp ? Math.min(a.rank, b.rank) : run.judgeWinnerRank;
    const winningCandidateRank = winner === "tie" || winner === "none" ? null : blindMapping[winner].rank;
    const round: HumanReviewRound = {
      winner, blindMapping, winningCandidateRank, judgeWinnerRank, feedback,
      reviewedAt: new Date().toISOString(),
      agreedWithJudge: winner === "none" ? null : winningCandidateRank === judgeWinnerRank,
      ...(annotations.length ? { annotations } : {}),
    };
    const record: HumanReviewRecord = previous
      ? { ...previous, followUpRounds: [round] }
      : { ...round, runDir, target: run.target, section: run.section, span: run.span ?? null, block: run.block ?? null, appliedToDoc: false };
    await saveHumanReview(repoRoot, record);
    return record;
  }, 5_000);
}
