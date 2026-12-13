import { randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { readTextIfExists, withDocLock, writeFileAtomic } from "../workspace/fs.js";
import type { HumanReviewAnnotation, ShadowRubricEntry } from "../types.js";
import type { EvalBattle } from "./runner.js";

export interface BlindReview {
  battleId: string;
  swapped: boolean;
  human: "A" | "B" | "tie" | "skip";
  judge: "A" | "B" | "tie";
  note: string;
  annotations?: HumanReviewAnnotation[];
}

function canonical(review: BlindReview) {
  if (!review.swapped || review.human === "tie" || review.human === "skip") return review.human;
  return review.human === "A" ? "B" : "A";
}

export function summarizeBlindReviews(reviews: readonly BlindReview[]) {
  const reviewed = reviews.filter(({ human }) => human !== "skip");
  const agreements = reviewed.filter((review) => canonical(review) === review.judge).length;
  return { reviewed: reviewed.length, agreements, agreementPercent: reviewed.length ? 100 * agreements / reviewed.length : null };
}

function sideBySide(a: string, b: string, width: number) {
  const wrap = (draft: string) => draft.replace(/\t/g, "    ").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "").split("\n")
    .flatMap((line) => line.match(new RegExp(`.{1,${width}}`, "gu")) ?? [""]);
  const left = wrap(a);
  const right = wrap(b);
  return [
    `${"Draft A".padEnd(width)} │ Draft B`,
    ...Array.from({ length: Math.max(left.length, right.length) }, (_, index) =>
      `${(left[index] ?? "").padEnd(width)} │ ${right[index] ?? ""}`),
  ].join("\n");
}

type InteractiveBattle = {
  battle: EvalBattle;
  swapped: boolean;
  save(human: BlindReview["human"], note: string, annotations?: HumanReviewAnnotation[]): Promise<void>;
};

export async function runBlindReview(options: {
  runDir: string;
  columns?: number;
  exportShadow?: string;
} & (
  | { ask(prompt: string): Promise<string>; show(text: string): void }
  | { reviewBattle(context: InteractiveBattle): Promise<"next" | "quit"> }
)) {
  return withDocLock(options.runDir, "blind-review", async () => {
    const { battles } = JSON.parse(await readFile(path.join(options.runDir, "summary.json"), "utf8")) as {
      battles: EvalBattle[];
    };
    const checkpoint = path.join(options.runDir, "blind-reviews.json");
    const raw = await readTextIfExists(checkpoint);
    const current = new Map(battles.map((battle) => [battle.id, battle]));
    const saved: BlindReview[] = raw === null ? [] : JSON.parse(raw);
    const reviews = new Map(saved.map((review) => [review.battleId, review]));
    const width = Math.max(16, Math.floor(((options.columns ?? 100) - 3) / 2));

    for (const battle of battles) {
      if (reviews.has(battle.id)) continue;
      const swapped = randomInt(2) === 1;
      const save: InteractiveBattle["save"] = async (human, note, annotations) => {
        const review: BlindReview = { battleId: battle.id, swapped, judge: battle.judgment.winner, human, note, ...(annotations?.length ? { annotations } : {}) };
        const next = new Map(reviews).set(battle.id, review);
        await writeFileAtomic(checkpoint, JSON.stringify([...next.values()], null, 2) + "\n");
        reviews.set(battle.id, review);
      };
      if ("reviewBattle" in options) {
        if (await options.reviewBattle({ battle, swapped, save }) === "quit") break;
        continue;
      }
      const [a, b] = swapped ? [battle.b.draft, battle.a.draft] : [battle.a.draft, battle.b.draft];
      options.show(sideBySide(a, b, width));
      let human = "";
      while (!["a", "b", "tie", "skip", "quit"].includes(human)) {
        human = (await options.ask("Preferred draft (A/B/tie/skip/quit)? ")).trim().toLowerCase();
      }
      if (human === "quit") break;
      const note = human === "skip" ? "" : (await options.ask("Taste note (optional)? ")).trim().replace(/\s+/gu, " ");
      await save(human === "a" || human === "b" ? human.toUpperCase() as "A" | "B" : human as "tie" | "skip", note);
    }

    const results = [...reviews.values()].filter((review) => current.has(review.battleId));
    if (options.exportShadow) {
      const entries: ShadowRubricEntry[] = [];
      for (const review of results) {
        if (!review.note || (review.human !== "A" && review.human !== "B")) continue;
        entries.push({
          id: `blind-${review.battleId}`, title: "Editorial preference", status: "hypothesis",
          rule: review.note, source: "blind_ab", evidenceCount: 1, confidence: 0.25,
          surfaces: [current.get(review.battleId)!.surface], updatedAt: new Date().toISOString(),
        });
      }
      await writeFileAtomic(options.exportShadow, JSON.stringify(entries, null, 2) + "\n");
    }
    return summarizeBlindReviews(results);
  });
}
