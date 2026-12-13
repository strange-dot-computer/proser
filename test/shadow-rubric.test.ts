import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runZeroContextWriter } from "../src/roles/writer.js";
import type { LlmRequest, ShadowRubricMutation } from "../src/types.js";

import {
  applyShadowMutations,
  captureManualIdeDiff,
  loadShadowRubric,
  saveShadowRubric,
} from "../src/workspace/shadow-rubric.js";

const openingHypothesis = {
  kind: "add_hypothesis",
  entry: {
    id: "opening",
    axis: "Opening register",
    lowPoleRejected: "Staccato",
    targetSweetSpot: "Connected prose",
    source: "chat_critique",
  },
} satisfies ShadowRubricMutation;

let repoRoot: string;
beforeEach(async () => {
  repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-shadow-"));
});
afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

it("snapshots the full spliced document without exposing the rubric in normal Writer prompts", async () => {
  const requests: LlmRequest[] = [];
  const target = path.join(repoRoot, "guide.md");
  await writeFile(target, "# Guide\n\n## Setup\n\nOld setup.\n\n## Usage\n\nRun it.\n");
  const params = {
    repoRoot,
    docSlug: "guide",
    docConfig: { surface: "guide", target: "guide.md" },
    config: { defaults: { provider: "mock", model: "mock" }, roles: {}, docs: {} },
    lifecycle: "fresh_section" as const,
    targetSection: "Setup",
    llm: {
      async complete(request: LlmRequest) {
        requests.push(request);
        return { text: "## Setup\n\nInstall it.", toolCalls: [], stopReason: "stop" as const };
      },
    },
  };

  const hypothesis = applyShadowMutations([], [openingHypothesis]);
  await saveShadowRubric(repoRoot, applyShadowMutations(hypothesis, [{ kind: "reinforce", id: "opening" }]));
  expect(await captureManualIdeDiff(repoRoot, "guide", "guide.md")).toBe("");
  await symlink(".proser/shadow-rubric.md", path.join(repoRoot, "local-style.md"));
  await expect(runZeroContextWriter({
    ...params,
    docConfig: { ...params.docConfig, plan: "local-style.md" },
  })).rejects.toThrow("shadow rubric cannot be configured");
  const result = await runZeroContextWriter({ ...params, peerDocs: ["local-style.md"] });
  expect(result.after).toContain("## Usage\n\nRun it.");
  expect(await readFile(path.join(repoRoot, ".proser/snapshots/guide.last.md"), "utf8"))
    .toBe(await readFile(target, "utf8"));
  expect(JSON.stringify(requests[0])).not.toContain("Connected prose");
  expect(await captureManualIdeDiff(repoRoot, "guide", "guide.md")).toBe("");

  await writeFile(target, result.after.replace("Run it.\n", "Run the tool."));
  const diff = await captureManualIdeDiff(repoRoot, "guide", "guide.md");
  expect(diff).toContain("--- a/.proser/snapshots/guide.last.md");
  expect(diff).toContain("+++ b/guide.md");
  expect(diff).toContain("-Run it.\n+Run the tool.\n\\ No newline at end of file");

  await runZeroContextWriter({ ...params, shadowRubricInWriter: true });
  expect(requests[1].systemPrompt).toContain("Connected prose");
  expect(requests[1].systemPrompt).not.toContain("Staccato");
});

it("keeps rejected poles through opposing critiques and records conflicts without scoring them", () => {
  const turn98 = applyShadowMutations([], [openingHypothesis]);
  expect(turn98[0]).toMatchObject({ status: "hypothesis", evidenceCount: 1 });
  const turn111 = applyShadowMutations(turn98, [
    { kind: "narrow_axis", id: "opening", pole: "high", rejected: "Essayistic", targetSweetSpot: "Direct with connective prose" },
    { kind: "reinforce", id: "opening" },
  ]);
  expect(turn111[0]).toMatchObject({
    status: "active",
    evidenceCount: 2,
    lowPoleRejected: "Staccato",
    highPoleRejected: "Essayistic",
    targetSweetSpot: "Direct with connective prose",
  });
  expect(turn98[0].highPoleRejected).toBeUndefined();

  const turn123 = applyShadowMutations(turn111, [
    { kind: "narrow_axis", id: "opening", pole: "low", rejected: "Choppy", targetSweetSpot: "Essayistic" },
    { kind: "flag_conflict", id: "opening", reason: "Opening may need more context on tutorials." },
  ]);
  expect(turn123[0]).toMatchObject({
    ...turn111[0],
    updatedAt: expect.any(String),
    conflicts: ["Opening may need more context on tutorials."],
  });
});

it("deduplicates an axis while allowing distinct corroboration to graduate it", () => {
  const entries = applyShadowMutations([], [openingHypothesis]);
  expect(applyShadowMutations(entries, [{
    kind: "add_hypothesis",
    entry: { ...openingHypothesis.entry, id: "duplicate", axis: " OPENING  REGISTER " },
  }])).toEqual(entries);
  expect(applyShadowMutations(entries, [{ kind: "reinforce", id: "opening" }])[0])
    .toMatchObject({ status: "active", evidenceCount: 2 });
});

it("rejects project- or draft-contaminated shadow mutations while allowing clean craft rules", () => {
  const contaminated: ShadowRubricMutation[] = [
    {
      kind: "add_hypothesis",
      entry: {
        id: "backtick-leak",
        axis: "Identifier framing",
        highPoleRejected: "Mentioning `createRegistryHandler` too early",
        targetSweetSpot: "Defer helper symbols to the code block.",
        source: "chat_critique",
      },
    },
    {
      kind: "add_hypothesis",
      entry: {
        id: "ext-leak",
        axis: "Opening jargon",
        highPoleRejected: "Dropping .puddle in the cold open",
        targetSweetSpot: "Introduce custom file extensions only after payoff.",
        source: "chat_critique",
      },
    },
    {
      kind: "add_hypothesis",
      entry: {
        id: "quote-leak",
        axis: "Quickstart caveats",
        highPoleRejected: 'Fighting strawmen like "no external daemon" in install steps',
        targetSweetSpot: "Keep install steps positive and instructional.",
        source: "chat_critique",
      },
    },
    {
      kind: "add_hypothesis",
      entry: {
        id: "path-flag-leak",
        axis: "Link regression",
        highPoleRejected: "Linking back to /docs/quickstart or passing --verbose",
        targetSweetSpot: "Intercept prerequisites early.",
        source: "chat_critique",
      },
    },
  ];
  expect(applyShadowMutations([], contaminated)).toEqual([]);

  const clean: ShadowRubricMutation = {
    kind: "add_hypothesis",
    entry: {
      id: "natural-contractions",
      axis: "Contraction cadence",
      highPoleRejected: "Stiff uncontracted negatives before/after examples",
      targetSweetSpot: "Use natural contractions unless deliberate rhythm requires emphasis.",
      source: "chat_critique",
    },
  };
  const saved = applyShadowMutations([], [clean]);
  expect(saved).toHaveLength(1);
  // Contaminated narrow_axis on an existing clean entry is also ignored.
  const narrowed = applyShadowMutations(saved, [{
    kind: "narrow_axis",
    id: "natural-contractions",
    pole: "low",
    rejected: "Dropping aegis.policy.yaml without context",
    targetSweetSpot: "Keep examples grounded.",
  }]);
  expect(narrowed).toEqual(saved);
});

it("renders watch items and the 15 strongest active checks while preserving evidence in JSON", async () => {
  expect(await loadShadowRubric(repoRoot)).toEqual([]);
  const [watch] = applyShadowMutations([], [openingHypothesis]);
  const active = Array.from({ length: 16 }, (_, index) => ({
    ...watch,
    id: `axis-${index}`,
    axis: `Axis ${index}`,
    status: "active" as const,
    evidenceCount: index + 2,
  }));
  const entries = [watch, ...active];
  await saveShadowRubric(repoRoot, entries);
  expect(await loadShadowRubric(repoRoot)).toEqual(entries);
  const markdown = await readFile(path.join(repoRoot, ".proser/shadow-rubric.md"), "utf8");
  expect(markdown.match(/^- \*\*Axis /gm)).toHaveLength(15);
  expect(markdown).not.toContain("**Axis 0**");
  expect(markdown).toContain("## Hypotheses (watch only)\n\n- **Opening register**");
});
