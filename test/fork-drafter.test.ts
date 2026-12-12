import { describe, expect, it } from "vitest";
import { draftsCollapsed, routeDraftStrategy } from "../src/roles/fork-drafter.js";
import { classifyDraftSlop } from "../src/roles/critic.js";

const revision = {
  lifecycle: "continue",
  surface: "readme",
  latestUserTurn: "Tighten the wording in the opening.",
  writerTurnCount: 3,
  consecutiveTonalRevisions: 0,
} as const;

describe("drafting classifier fallbacks", () => {
  it.each([
    ["surgical revision", {}, "fork_only"],
    ["flagship opening", { targetSection: "__lead__" }, "fork_and_fresh"],
    ["structural pivot", { latestUserTurn: "Rethink the document." }, "fork_and_fresh"],
    ["initial full draft", { lifecycle: "fresh_doc", writerTurnCount: 0 }, "fork_and_fresh"],
    ["second tonal reversal", { consecutiveTonalRevisions: 2 }, "fresh_only"],
    ["new Writer without reusable history", { writerTurnCount: 0 }, "fresh_only"],
  ] as const)("routes %s when a classifier is unavailable", async (_name, change, expected) => {
    expect(await routeDraftStrategy({ ...revision, ...change })).toBe(expected);
  });

  it("accepts a classifier routing decision for an ambiguous local revision", async () => {
    expect(await routeDraftStrategy(revision, async () => ({
      strategy: { choice: "fork_and_fresh", probabilities: { fork_and_fresh: 0.9 } },
    }))).toBe("fork_and_fresh");
  });

  it("requires a confident paraphrase judgment to collapse different text", async () => {
    const original = "Run the CLI to produce a signed artifact.";
    const alternative = "The CLI produces a signed artifact.";
    expect(await draftsCollapsed(original, alternative)).toBe(false);
    expect(await draftsCollapsed(original, alternative, async ({ diff }) => {
      expect(diff).toContain(`-${original}`);
      expect(diff).toContain(`+${alternative}`);
      return { substantively_different: { choice: "no", probabilities: { no: 0.95 } } };
    })).toBe(true);
    expect(await draftsCollapsed(original, alternative, async () => ({
      substantively_different: { choice: "no", probabilities: { no: 0.55 } },
    }))).toBe(false);
  });

  it("retains the highest defect score and flags the responsible paragraph", async () => {
    const report = await classifyDraftSlop("First paragraph.\n\nSecond paragraph.", async (_, questions) =>
      Object.fromEntries(Object.keys(questions).map((key) => [key, {
        choice: "absent",
        probabilities: { present: key === "1:false_binary" ? 0.49 : 0.1 },
      }])),
    );
    expect(report?.scores.false_binary).toBe(0.49);
    expect(report?.flaggedParagraphs).toEqual([{
      paragraphIndex: 2, labels: { false_binary: 0.49 }, excerpt: "Second paragraph.",
    }]);
  });

  it("leaves incomplete classifier results to the Reviewer", async () => {
    expect(await classifyDraftSlop("A paragraph.", async () => ({}))).toBeUndefined();
  });
});
