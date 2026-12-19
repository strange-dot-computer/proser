import { describe, expect, it } from "vitest";
import { draftsCollapsed } from "../src/roles/fork-drafter.js";
import { classifyDraftSlop } from "../src/roles/critic.js";

describe("drafting classifier fallbacks", () => {
  it("requires a confident paraphrase judgment to collapse different text", async () => {
    const original = "Run the CLI to produce a signed artifact.";
    const alternative = "The CLI produces a signed artifact.";
    expect(await draftsCollapsed(original, alternative)).toBe(false);
    expect(await draftsCollapsed(original, alternative, async ({ diff }) => {
      expect(diff).toContain(`-${original}`);
      expect(diff).toContain(`+${alternative}`);
      return { substantively_different: { type: "bool", probability: 0.05 } };
    })).toBe(true);
    expect(await draftsCollapsed(original, alternative, async () => ({
      substantively_different: { type: "bool", probability: 0.45 },
    }))).toBe(false);
  });

  it("retains the highest defect score and flags the responsible paragraph", async () => {
    const report = await classifyDraftSlop("First paragraph.\n\nSecond paragraph.", async (_, questions) =>
      Object.fromEntries(Object.keys(questions).map((key) => [key, {
        type: "bool",
        probability: key === "1:false_binary" ? 0.49 : 0.1,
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
