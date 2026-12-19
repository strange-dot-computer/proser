import {
  followUpCandidates, loadHumanReview, readHumanReviewCandidate, resolveCompareTarget, saveHumanReviewRound, skipHumanReviewFollowUp,
} from "../workspace/human-review.js";
import type { HumanReviewCandidate, HumanReviewRecord, HumanReviewRound } from "../types.js";
import { draftLabels, optionLetters, shuffleBlindOptions } from "./blind-options.js";
import {
  blindOptionLabel, COMPARE_HEADER_COPY, COMPARE_REVEAL_COPY,
  formatComparisonRound, formatProvenanceLine,
} from "./copy.js";
import type { ReaderMode } from "./reader-mode.js";
import type { ComparisonRound, ComparisonScreen, Reveal } from "./comparison.js";

export async function resolveComparison(cwd: string, inputPath?: string) {
  const target = await resolveCompareTarget(cwd, inputPath);
  if (!target) throw new Error(COMPARE_HEADER_COPY.emptyState);
  return target;
}

function revealRound(round: HumanReviewRecord | HumanReviewRound, title?: string): Reveal["rounds"][number] {
  const mapping: HumanReviewRecord["blindMapping"] = round.blindMapping;
  const rows = optionLetters.flatMap((letter, index) => {
    const candidate = mapping[letter];
    return candidate ? [formatProvenanceLine({
      label: blindOptionLabel(index), candidateNumber: candidate.rank,
      model: candidate.model ?? undefined, source: candidate.source ?? undefined, judgeScore: candidate.average,
      isWinner: letter === round.winner, isJudgePick: candidate.rank === round.judgeWinnerRank,
    })] : [];
  });
  if (round.winner === "tie") rows.push(COMPARE_REVEAL_COPY.tiePick);
  if (round.winner === "none") rows.push(COMPARE_REVEAL_COPY.nonePick);
  return {
    title, rows,
    agreement: round.winner === "none" ? COMPARE_REVEAL_COPY.judgeAgreement.neutral : round.agreedWithJudge === null
      ? COMPARE_REVEAL_COPY.noJudgePick
      : COMPARE_REVEAL_COPY.judgeAgreement[round.agreedWithJudge ? "agreed" : "overrode"],
  };
}

function comparisonReveal(review: HumanReviewRecord, multipleRounds: boolean): Reveal {
  return {
    rounds: [review, ...(review.followUpRounds ?? [])].map((round, index) =>
      revealRound(round, multipleRounds ? formatComparisonRound(index + 1) : undefined)),
    confirmation: COMPARE_REVEAL_COPY.savedPrefix + (review.appliedToDoc
      ? COMPARE_REVEAL_COPY.legacyAppliedSuffix
      : COMPARE_REVEAL_COPY.savedNoDiskSuffix),
  };
}

export async function runCompare(cwd: string, inputPath?: string, initialMode?: ReaderMode): Promise<void> {
  const { repoRoot, run } = await resolveComparison(cwd, inputPath);
  const saved = await loadHumanReview(repoRoot, run.runDir);
  const finalists = run.ranked.slice(0, 2);
  const multipleRounds = run.ranked.length === 3 && !saved?.blindMapping.C;
  const reveal = (review: HumanReviewRecord) => comparisonReveal(review, multipleRounds);
  const draftByRank = new Map<number, string>();

  function openRound(pool: HumanReviewCandidate[], followUp: boolean): ComparisonRound {
    const [a, b] = shuffleBlindOptions(pool);
    return {
      scoped: Boolean(run.section || run.span || run.block),
      options: draftLabels([draftByRank.get(a.rank)!, draftByRank.get(b.rank)!]),
      indicator: multipleRounds ? formatComparisonRound(followUp ? 2 : 1, 2) : undefined,
      async onSubmit(submission) {
        const record = await saveHumanReviewRound({
          ...submission, repoRoot, runDir: run.runDir, blindMapping: { A: a, B: b }, followUp,
        });
        const next = followUpCandidates(run, record);
        return next ? openRound(next, true) : reveal(record);
      },
      async onSkip() {
        if (followUp) return reveal(await skipHumanReviewFollowUp(repoRoot, run));
      },
    };
  }

  const resume = saved && followUpCandidates(run, saved);
  let screen: ComparisonScreen;
  if (saved && !resume) {
    screen = reveal(saved);
  } else {
    await Promise.all(run.ranked.map(async (candidate) => {
      const markdown = await readHumanReviewCandidate(repoRoot, run.runDir, candidate);
      if (markdown === null) throw new Error(COMPARE_HEADER_COPY.emptyState);
      draftByRank.set(candidate.rank, markdown);
    }));
    screen = openRound(resume || finalists, Boolean(resume));
  }
  const { runComparison } = await import("./comparison.js");
  await runComparison({ screen, target: run.target, initialMode });
}
