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
  kind: "add",
  entry: {
    id: "opening",
    title: "Opening register",
    rule: "Use connected prose without clipped staccato fragments.",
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
  await symlink(".proser/state/shadow-rubric.md", path.join(repoRoot, "local-style.md"));
  await expect(runZeroContextWriter({
    ...params,
    docConfig: { ...params.docConfig, plan: "local-style.md" },
  })).rejects.toThrow("shadow rubric cannot be configured");
  const result = await runZeroContextWriter({ ...params, peerDocs: ["local-style.md"] });
  expect(result.after).toContain("## Usage\n\nRun it.");
  expect(await readFile(path.join(repoRoot, ".proser/state/snapshots/guide.last.md"), "utf8"))
    .toBe(await readFile(target, "utf8"));
  expect(JSON.stringify(requests[0])).not.toContain("connected prose");
  expect(await captureManualIdeDiff(repoRoot, "guide", "guide.md")).toBe("");

  await writeFile(target, result.after.replace("Run it.\n", "Run the tool."));
  const diff = await captureManualIdeDiff(repoRoot, "guide", "guide.md");
  expect(diff).toContain("--- a/.proser/state/snapshots/guide.last.md");
  expect(diff).toContain("+++ b/guide.md");
  expect(diff).toContain("-Run it.\n+Run the tool.\n\\ No newline at end of file");

  await runZeroContextWriter({ ...params, shadowRubricInWriter: true });
  expect(requests[1].systemPrompt).toContain("Use connected prose");
});

it("refines plain-text rules across opposing critiques and records context notes", () => {
  const turn98 = applyShadowMutations([], [openingHypothesis]);
  expect(turn98[0]).toMatchObject({ status: "hypothesis", evidenceCount: 1 });
  const turn111 = applyShadowMutations(turn98, [
    {
      kind: "refine",
      id: "opening",
      rule: "Open directly on the task in connected prose: avoid essay preambles, but do not clip sentences into staccato.",
    },
    { kind: "reinforce", id: "opening" },
  ]);
  expect(turn111[0]).toMatchObject({
    status: "active",
    evidenceCount: 2,
    title: "Opening register",
    rule: "Open directly on the task in connected prose: avoid essay preambles, but do not clip sentences into staccato.",
  });

  const turn123 = applyShadowMutations(turn111, [
    { kind: "note", id: "opening", note: "Opening may need more context on tutorials." },
  ]);
  expect(turn123[0]).toMatchObject({
    ...turn111[0],
    updatedAt: expect.any(String),
    notes: ["Opening may need more context on tutorials."],
  });
});

it("deduplicates a preference title while allowing distinct corroboration to graduate it", () => {
  const entries = applyShadowMutations([], [openingHypothesis]);
  expect(applyShadowMutations(entries, [{
    kind: "add",
    entry: { ...openingHypothesis.entry, id: "duplicate", title: " OPENING  REGISTER " },
  }])).toEqual(entries);
  expect(applyShadowMutations(entries, [{ kind: "reinforce", id: "opening" }])[0])
    .toMatchObject({ status: "active", evidenceCount: 2 });
});

it("renders watch items and the 15 strongest active checks while preserving evidence in JSON", async () => {
  expect(await loadShadowRubric(repoRoot)).toEqual([]);
  const [watch] = applyShadowMutations([], [openingHypothesis]);
  const active = Array.from({ length: 16 }, (_, index) => ({
    ...watch,
    id: `axis-${index}`,
    title: `Axis ${index}`,
    status: "active" as const,
    evidenceCount: index + 2,
  }));
  const entries = [watch, ...active];
  await saveShadowRubric(repoRoot, entries);
  expect(await loadShadowRubric(repoRoot)).toEqual(entries);
  const markdown = await readFile(path.join(repoRoot, ".proser/state/shadow-rubric.md"), "utf8");
  expect(markdown.match(/^- \*\*Axis /gm)).toHaveLength(15);
  expect(markdown).not.toContain("**Axis 0**");
  expect(markdown).toContain("## Observed once (watch)\n\n- **Opening register**");
});
