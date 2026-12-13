import { runBlindReview } from "../eval/blind-review.js";
import { draftLabels } from "./blind-options.js";
import type { ReaderMode } from "./reader-mode.js";
import { runComparison } from "./comparison.js";
import {
  blindOptionLabel, COMPARE_REVEAL_COPY, formatJudgeAgreement,
  formatProvenanceLine,
} from "./copy.js";

export function runInteractiveEvalBlind(runDir: string, exportShadow?: string, initialMode?: ReaderMode) {
  return runBlindReview({
    runDir, exportShadow,
    async reviewBattle({ battle, swapped, save }) {
      const originals = [battle.a, battle.b];
      const order = swapped ? [1, 0] : [0, 1];
      const result = await runComparison({
        target: battle.fixtureId,
        initialMode,
        screen: {
          options: draftLabels([originals[order[0]].draft, originals[order[1]].draft]),
          onSkip: () => save("skip", ""),
          async onSubmit({ winner, feedback, annotations }) {
            await save(winner, feedback, annotations);
            const pickedOptionIndex = winner === "tie" ? undefined : winner === "A" ? 0 : 1;
            const judge = battle.judgment.winner;
            const judgeWinnerIndex = judge === "tie" ? undefined : order.indexOf(judge === "A" ? 0 : 1);
            return {
              rounds: [{
                rows: order.map((originalIndex, index) => formatProvenanceLine({
                  label: blindOptionLabel(index),
                  candidateNumber: originalIndex + 1,
                  model: originals[originalIndex].label,
                  isWinner: index === pickedOptionIndex,
                  isJudgePick: index === judgeWinnerIndex,
                })),
                agreement: winner === "tie"
                  ? judge === "tie" ? COMPARE_REVEAL_COPY.judgeAgreement.agreed : COMPARE_REVEAL_COPY.judgeAgreement.overrode
                  : formatJudgeAgreement({
                      decisionKind: "option",
                      pickedOptionIndex,
                      judgeWinnerIndex,
                    }),
              }],
              confirmation: COMPARE_REVEAL_COPY.savedPrefix + ".",
            };
          },
        },
      });
      return result === "quit" ? "quit" : "next";
    },
  });
}
