import { randomInt } from "node:crypto";
import type { HumanReviewRecord } from "../types.js";
import { blindOptionLabel, type DecisionChoice } from "./copy.js";

export function shuffleBlindOptions<T>(items: readonly T[], randomIndex: (limit: number) => number = randomInt): T[] {
  const order = [...items];
  for (let index = order.length - 1; index > 0; index--) {
    const picked = randomIndex(index + 1);
    [order[index], order[picked]] = [order[picked], order[index]];
  }
  return order;
}

export function draftLabels(markdown: readonly string[]) {
  return markdown.map((draft, index) => ({ label: blindOptionLabel(index), markdown: draft }));
}

export const optionLetters = ["A", "B", "C"] as const;

export function blindMapping(
  candidates: NonNullable<HumanReviewRecord["blindMapping"]["A"]>[],
): HumanReviewRecord["blindMapping"] {
  return Object.fromEntries(candidates.map((candidate, index) => [optionLetters[index], candidate]));
}

export function reviewWinner(choice: DecisionChoice): HumanReviewRecord["winner"] {
  if (choice.kind !== "option") return choice.kind;
  const letter = optionLetters[choice.optionIndex ?? -1];
  if (!letter) throw new Error("The selected option is unavailable.");
  return letter;
}
