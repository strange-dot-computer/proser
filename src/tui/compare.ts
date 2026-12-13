import { loadConfig } from "../workspace/config.js";
import {
  applyHumanReviewDecision, findLatestComparableRun, loadComparableRun, loadHumanReview,
  readHumanReviewCandidate, StaleHumanReviewDraftError,
} from "../workspace/human-review.js";
import type { HumanReviewRecord } from "../types.js";
import { blindMapping, draftLabels, optionLetters, reviewWinner, shuffleBlindOptions } from "./blind-options.js";
import {
  blindOptionLabel, buildDecisionChoices, COMPARE_HEADER_COPY, formatJudgeAgreement,
  formatProvenanceLine, formatSavedConfirmation,
} from "./copy.js";
import type { Reveal } from "./comparison.js";

export async function resolveComparison(repoRoot: string, runDir?: string) {
  const run = runDir ? await loadComparableRun(repoRoot, runDir) : await findLatestComparableRun(repoRoot);
  if (!run) throw new Error(COMPARE_HEADER_COPY.emptyState);
  return run;
}

function mappedOptions(record: HumanReviewRecord) {
  return optionLetters.flatMap((letter) => {
    const candidate = record.blindMapping[letter];
    return candidate ? [{ letter, candidate }] : [];
  });
}

function comparisonReveal(record: HumanReviewRecord): Reveal {
  const entries = mappedOptions(record);
  const pickedOptionIndex = entries.findIndex(({ letter }) => letter === record.winner);
  const judgeWinnerIndex = entries.findIndex(({ candidate }) => candidate.rank === record.judgeWinnerRank);
  const choices = buildDecisionChoices(entries.length);
  const decision = pickedOptionIndex >= 0 ? choices[pickedOptionIndex]
    : choices.find((choice) => choice.kind === record.winner);
  if (!decision) throw new Error("The saved decision does not match the compared options.");
  return {
    rows: entries.map(({ candidate }, index) => {
      const line = formatProvenanceLine({
        label: blindOptionLabel(index), candidateNumber: candidate.rank,
        model: candidate.model ?? undefined, judgeScore: candidate.average,
        isWinner: index === pickedOptionIndex, isJudgePick: index === judgeWinnerIndex,
      });
      return candidate.source ? `${line} | ${candidate.source}` : line;
    }),
    agreement: formatJudgeAgreement({
      decisionKind: decision.kind,
      pickedOptionIndex: pickedOptionIndex >= 0 ? pickedOptionIndex : undefined,
      judgeWinnerIndex: judgeWinnerIndex >= 0 ? judgeWinnerIndex : undefined,
    }),
    confirmation: formatSavedConfirmation({
      decisionLabel: decision.label, appliedToDisk: record.appliedToDoc, targetPath: record.target,
    }),
  };
}

export async function runCompare(repoRoot: string, runDir?: string): Promise<void> {
  const run = await resolveComparison(repoRoot, runDir);
  const saved = await loadHumanReview(repoRoot, run.runDir);
  const ordered = saved ? mappedOptions(saved).map(({ candidate }) => candidate) : shuffleBlindOptions(run.ranked);
  const mapping = blindMapping(ordered);
  const drafts = await Promise.all(ordered.map(async (candidate) => {
    const markdown = await readHumanReviewCandidate(repoRoot, run.runDir, candidate);
    if (markdown === null) throw new Error(COMPARE_HEADER_COPY.emptyState);
    return markdown;
  }));
  const config = await loadConfig(repoRoot);
  const { runComparison } = await import("./comparison.js");
  await runComparison({
    options: draftLabels(drafts),
    target: run.target,
    allowApply: true,
    savedReveal: saved ? comparisonReveal(saved) : undefined,
    async onSubmit({ choice, feedback, apply }) {
      try {
        const record = await applyHumanReviewDecision({
          repoRoot, config, runDir: run.runDir, winner: reviewWinner(choice), blindMapping: mapping, feedback, apply,
        });
        return comparisonReveal(record);
      } catch (error) {
        if (error instanceof StaleHumanReviewDraftError) {
          throw new Error("The document changed since this run. Save again to record your decision without applying the draft.");
        }
        throw error;
      }
    },
  });
}
