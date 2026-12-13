import { randomInt } from "node:crypto";
import { blindOptionLabel } from "./copy.js";

export function shuffleBlindOptions<T>(items: readonly T[], randomIndex: (limit: number) => number = randomInt): T[] {
  const order = [...items];
  for (let index = order.length - 1; index > 0; index--) {
    const picked = randomIndex(index + 1);
    [order[index], order[picked]] = [order[picked], order[index]];
  }
  return order;
}

export function draftLabels([a, b]: readonly [string, string]) {
  return [
    { label: blindOptionLabel(0), markdown: a },
    { label: blindOptionLabel(1), markdown: b },
  ] satisfies [{ label: string; markdown: string }, { label: string; markdown: string }];
}

export const optionLetters = ["A", "B", "C"] as const;
