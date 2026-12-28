import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { draftsCollapsed, runForkDrafter } from "../src/roles/fork-drafter.js";
import { classifyDraftSlop } from "../src/roles/critic.js";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { createDefaultConfig, resolveLayeredGuides } from "../src/workspace/config.js";
import type { LlmMessage } from "../src/types.js";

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

describe("runForkDrafter handoff and fresh guide tail", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("keeps the prefix intact, frames an editorial handoff, refreshes taste/writer/surface/product guides, and excludes REVIEW.md", async () => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-fork-drafter-"));
    tempDirs.push(repoRoot);
    await mkdir(path.join(repoRoot, ".proser", "surfaces"), { recursive: true });
    await writeFile(path.join(repoRoot, ".proser", "TASTE.md"), "# Taste\n\nTASTE_FRESH_TOKEN: natural direct voice.\n", "utf8");
    await writeFile(path.join(repoRoot, ".proser", "WRITER.md"), "# Writer\n\nWRITER_FRESH_TOKEN: lead with payoff.\n", "utf8");
    await writeFile(path.join(repoRoot, ".proser", "surfaces", "readme.md"), "SURFACE_FRESH_TOKEN: quick proof first.\n", "utf8");
    await writeFile(path.join(repoRoot, ".proser", "PRODUCT.md"), "# Product\n\nPRODUCT_FRESH_TOKEN: compiles rules to SQL.\n", "utf8");
    await writeFile(path.join(repoRoot, ".proser", "REVIEW.md"), "# Review\n\nREVIEW_ONLY_TOKEN: flag distal demonstratives.\n", "utf8");

    const prefixMessages: LlmMessage[] = [
      { role: "user", content: "Tighten the intro." },
    ];
    let capturedMessages: LlmMessage[] = [];
    await runForkDrafter({
      repoRoot,
      docConfig: { target: "README.md", surface: "readme" },
      targetSection: "__lead__",
      direction: "Tighten the opening to two sentences.",
      messages: prefixMessages,
      async complete(messages) {
        capturedMessages = messages;
        return { text: "# Demo\n\nTight opening.\n", toolCalls: [], stopReason: "stop" };
      },
    });

    expect(capturedMessages).toHaveLength(2);
    expect(capturedMessages[0]).toEqual(prefixMessages[0]);
    const tail = capturedMessages[1].content;
    expect(tail).toContain("Editorial handoff for Writer pass");
    expect(tail).not.toContain("ignore any earlier instruction");
    expect(tail).toContain("TASTE_FRESH_TOKEN");
    expect(tail).toContain("WRITER_FRESH_TOKEN");
    expect(tail).toContain("SURFACE_FRESH_TOKEN");
    expect(tail).toContain("PRODUCT_FRESH_TOKEN");
    expect(tail).toMatch(/## Editorial direction\nTighten the opening to two sentences\.$/);
    expect(tail).not.toContain("REVIEW_ONLY_TOKEN");
    expect(tail).not.toContain("\u2014");
  });

  it.each(["taste", "product"] as const)("omits unchanged %s and refreshes the guide with a deleted paragraph", async (unchanged) => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-fork-prefix-"));
    tempDirs.push(repoRoot);
    const guideRoot = path.join(repoRoot, ".proser");
    await mkdir(path.join(guideRoot, "surfaces"), { recursive: true });
    const guides = { taste: "# Taste\n\nUse a peer voice.", product: "# Product\n\nCompiles rules to SQL." };
    await writeFile(path.join(guideRoot, "TASTE.md"), guides.taste);
    await writeFile(path.join(guideRoot, "PRODUCT.md"), guides.product);
    await writeFile(path.join(guideRoot, "WRITER.md"), "Lead with payoff.");
    await writeFile(path.join(guideRoot, "surfaces/readme.md"), "Show proof early.");
    const config = createDefaultConfig();
    const layered = await resolveLayeredGuides(repoRoot, config, "readme");
    const changed = unchanged === "taste" ? "product" : "taste";
    const older = { ...layered, [changed]: layered[changed] + "\n\nThis paragraph was removed." };
    const prefix: Context = {
      messages: [{
        role: "system",
        content: `## Product context\n${older.product}\n\n## Style and voice\n${older.taste}\n\n## Editorial planning\nPlan within scope.`,
        timestamp: 0,
      }],
    };
    let tail: unknown;
    await runForkDrafter({
      repoRoot,
      docConfig: { target: "README.md", surface: "readme" },
      config,
      direction: "Open with a runnable example.",
      prefix,
      async complete(context) {
        tail = context.messages.at(-1)?.content;
        return { content: [{ type: "text", text: "# Demo\n\nAn example." }], stopReason: "stop" } as AssistantMessage;
      },
    });
    expect(tail).not.toContain(guides[unchanged]);
    expect(tail).toContain(guides[changed]);
    expect(tail).toContain("Lead with payoff.");
    expect(tail).toContain("Show proof early.");
  });
});
