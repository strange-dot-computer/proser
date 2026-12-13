import { runBlindReview } from "../eval/blind-review.js";
import { draftLabels, reviewWinner } from "./blind-options.js";
import type { ReaderMode } from "./reader-mode.js";
import { runComparison } from "./comparison.js";
import {
  blindOptionLabel, COMPARE_REVEAL_COPY, formatJudgeAgreement,
  formatProvenanceLine, formatSavedConfirmation,
} from "./copy.js";

export function runInteractiveEvalBlind(runDir: string, exportShadow?: string, initialMode?: ReaderMode) {
  return runBlindReview({
    runDir, exportShadow,
    reviewBattle({ battle, swapped, save }) {
      const originals = [battle.a, battle.b];
      const order = swapped ? [1, 0] : [0, 1];
      return runComparison({
        options: draftLabels(order.map((index) => originals[index].draft)),
        target: battle.fixtureId,
        allowApply: false,
        initialMode,
        async onSubmit({ choice, feedback }) {
          const winner = reviewWinner(choice);
          await save(winner === "blend" || winner === "none" || winner === "C" ? "skip" : winner, feedback);
          const judge = battle.judgment.winner;
          const judgeWinnerIndex = judge === "tie" ? undefined : order.indexOf(judge === "A" ? 0 : 1);
          return {
            rows: order.map((originalIndex, index) => formatProvenanceLine({
              label: blindOptionLabel(index),
              candidateNumber: originalIndex + 1,
              model: originals[originalIndex].label,
              isWinner: index === choice.optionIndex,
              isJudgePick: index === judgeWinnerIndex,
            })),
            agreement: winner === "tie"
              ? judge === "tie" ? COMPARE_REVEAL_COPY.judgeAgreement.agreed : COMPARE_REVEAL_COPY.judgeAgreement.overrode
              : formatJudgeAgreement({
                  decisionKind: choice.kind,
                  pickedOptionIndex: choice.optionIndex,
                  judgeWinnerIndex,
                }),
            confirmation: formatSavedConfirmation({ decisionLabel: choice.label, appliedToDisk: false }),
          };
        },
      });
    },
  });
}
