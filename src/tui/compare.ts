import {
  followUpCandidates, loadHumanReview, readHumanReviewCandidate, resolveCompareTarget, saveHumanReviewRound,
} from "../workspace/human-review.js";
import type { HumanReviewRecord, HumanReviewRound } from "../types.js";
import { draftLabels, optionLetters, shuffleBlindOptions } from "./blind-options.js";
import {
  blindOptionLabel, COMPARE_HEADER_COPY, COMPARE_REVEAL_COPY, COMPARE_REVIEW_COPY,
  formatJudgeAgreement, formatProvenanceLine,
} from "./copy.js";
import type { ReaderMode } from "./reader-mode.js";
import type { Reveal } from "./comparison.js";

export async function resolveComparison(cwd: string, inputPath?: string) {
  const target = await resolveCompareTarget(cwd, inputPath);
  if (!target) throw new Error(COMPARE_HEADER_COPY.emptyState);
  return target;
}

function comparisonReveal(round: HumanReviewRecord | HumanReviewRound, followUp?: string): Reveal {
  const mapping: HumanReviewRecord["blindMapping"] = round.blindMapping;
  const entries = optionLetters.flatMap((letter) => {
    const candidate = mapping[letter];
    return candidate ? [{ letter, candidate }] : [];
  });
  const picked = entries.findIndex(({ letter }) => letter === round.winner);
  const judge = entries.findIndex(({ candidate }) => candidate.rank === round.judgeWinnerRank);
  return {
    rows: entries.map(({ candidate }, index) =>
      formatProvenanceLine({
        label: blindOptionLabel(index), candidateNumber: candidate.rank,
        model: candidate.model ?? undefined, judgeScore: candidate.average,
        isWinner: index === picked, isJudgePick: index === judge,
      }) + (candidate.source ? ` | ${candidate.source}` : "")),
    agreement: round.agreedWithJudge !== null
      ? COMPARE_REVEAL_COPY.judgeAgreement[round.agreedWithJudge ? "agreed" : "overrode"]
      : formatJudgeAgreement({
          decisionKind: picked < 0 ? "tie" : "option",
          pickedOptionIndex: picked < 0 ? undefined : picked, judgeWinnerIndex: judge < 0 ? undefined : judge,
        }),
    confirmation: COMPARE_REVEAL_COPY.savedPrefix + ("appliedToDoc" in round && round.appliedToDoc
      ? COMPARE_REVEAL_COPY.legacyAppliedSuffix
      : COMPARE_REVEAL_COPY.savedNoDiskSuffix),
    followUp,
  };
}

export async function runCompare(cwd: string, inputPath?: string, initialMode?: ReaderMode): Promise<void> {
  const { repoRoot, run } = await resolveComparison(cwd, inputPath);
  let saved = await loadHumanReview(repoRoot, run.runDir);
  const { runComparison } = await import("./comparison.js");
  const nextLabel = (record: HumanReviewRecord) => followUpCandidates(run, record)
    ? record.winner === "tie" ? COMPARE_REVIEW_COPY.nextRoundAfterTie : COMPARE_REVIEW_COPY.nextRound
    : undefined;

  let followUp = false;
  while (true) {
    const pool = followUp && saved ? followUpCandidates(run, saved) : run.ranked.slice(0, 2);
    if (!pool) return;
    const [a, b] = shuffleBlindOptions(pool);
    const drafts = await Promise.all([a, b].map(async (candidate) => {
      const markdown = await readHumanReviewCandidate(repoRoot, run.runDir, candidate);
      if (markdown === null) throw new Error(COMPARE_HEADER_COPY.emptyState);
      return markdown;
    }));
    const result = await runComparison({
      options: draftLabels([drafts[0], drafts[1]]),
      target: run.target,
      initialMode,
      savedReveal: !followUp && saved
        ? comparisonReveal(saved.followUpRounds?.at(-1) ?? saved, nextLabel(saved))
        : undefined,
      async onSubmit(submission) {
        saved = await saveHumanReviewRound({
          ...submission, repoRoot, runDir: run.runDir, blindMapping: { A: a, B: b }, followUp,
        });
        return comparisonReveal(saved.followUpRounds?.at(-1) ?? saved, nextLabel(saved));
      },
    });
    if (result !== "follow-up" || followUp) return;
    followUp = true;
  }
}
