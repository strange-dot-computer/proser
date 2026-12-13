import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { blindMapping, draftLabels, reviewWinner, shuffleBlindOptions } from "../src/tui/blind-options.js";
import { resolveComparison } from "../src/tui/compare.js";
import { buildDecisionChoices } from "../src/tui/copy.js";
import { classifyDiff, jumpSection, layoutReader, parseReaderMarkdown, wrapWords } from "../src/tui/reader.js";
import { parseReaderModeFlags } from "../src/tui/reader-mode.js";
import { initialDecision, mouseWheelLines, readerMode, readerPair, readerView, updateDecision, updateReader } from "../src/tui/state.js";

it("wraps at word boundaries and preserves wide glyphs and oversized tokens", () => {
  expect(wrapWords("alpha beta gamma", 8)).toEqual(["alpha", "beta", "gamma"]);
  expect(wrapWords("one two", 3)).toEqual(["one", "two"]);
  expect(wrapWords("東京 café", 5)).toEqual(["東京", "café"]);
  expect(wrapWords("123456789", 4)).toEqual(["1234", "5678", "9"]);
});

it("aligns unchanged lines after an insertion and marks a replacement as changed", () => {
  expect(classifyDiff(["same", "old phrasing", "shared"], ["extra", "same", "new phrasing", "shared"])).toEqual([
    { right: 0, changed: true },
    { left: 0, right: 1, changed: false },
    { left: 1, right: 2, changed: true },
    { left: 2, right: 3, changed: false },
  ]);
});

it("jumps to rendered H2 offsets after wrapping and pane alignment", () => {
  const left = parseReaderMarkdown("Several long opening words here\n## First\nShort.");
  const right = parseReaderMarkdown("Several long opening words here\nAn inserted paragraph\n## First\nShort.");
  const diff = classifyDiff(left.map(({ key }) => key), right.map(({ key }) => key));
  const single = layoutReader(left, right, diff, 14, 14, false);
  const pair = layoutReader(left, right, diff, 14, 14, true);
  expect(single.leftSections).toEqual([3]);
  expect(pair.leftSections).toEqual([5]);
  expect(pair.rightSections).toEqual([5]);
  expect(jumpSection(pair.leftSections, 0, 1)).toBe(5);
  expect(jumpSection(pair.leftSections, 6, -1)).toBe(5);
  expect(jumpSection(pair.leftSections, 5, -1)).toBe(0);
});

it("keeps the shuffled draft labels aligned with the stored ranks", () => {
  const entries = [1, 2, 3].map((rank) => ({
    rank, file: `candidate-${rank}.md`, model: "model", source: "writer", average: 4, angle: null,
  }));
  const order = shuffleBlindOptions(entries, () => 0);
  expect(order.map(({ rank }) => rank)).toEqual([2, 3, 1]);
  expect(entries.map(({ rank }) => rank)).toEqual([1, 2, 3]);
  expect(draftLabels(order.map(({ file }) => file))[0]).toEqual({ label: "Option A", markdown: "candidate-2.md" });
  const picked = reviewWinner(buildDecisionChoices(3)[0]);
  expect(blindMapping(order)[picked as "A"]?.rank).toBe(2);
});

it("chooses a responsive default, preserves manual view selection, and cycles three-way pairs", () => {
  const initial = { active: 0, offset: 0, lens: false };
  const status = { columns: 109, optionCount: 3, viewport: 10, maxOffset: 35, sections: [0, 13] };
  expect(readerView(initial, 109)).toBe("single");
  expect(readerView(initial, 110)).toBe("side-by-side");
  const wide = updateReader(initial, "", { tab: true }, status);
  expect(readerView(wide, 70)).toBe("side-by-side");
  const third = updateReader(wide, "3", {}, status);
  expect(readerPair(third.active, 3, true)).toEqual([2, 0]);
  const first = updateReader(third, "", { rightArrow: true }, status);
  expect(first.active).toBe(0);
  const paged = updateReader(first, "d", { ctrl: true }, status);
  expect(paged).toMatchObject({ offset: 10, lens: false });
  expect(updateReader(paged, "]", {}, status).offset).toBe(13);
  expect(updateReader(paged, "d", {}, status).lens).toBe(true);
});

it("defaults to Flow on narrow terminals and honors explicit reader modes", () => {
  expect(readerMode({}, 64)).toBe("flow");
  expect(readerMode({}, 65)).toBe("viewport");
  expect(readerMode({ modeOverride: parseReaderModeFlags({ flow: true }) }, 140)).toBe("flow");
  expect(readerMode({ modeOverride: parseReaderModeFlags({ viewport: true }) }, 40)).toBe("viewport");

  const status = { columns: 40, optionCount: 3, viewport: 10, maxOffset: 30, sections: [] };
  const initial = { active: 0, offset: 0, lens: false };
  const viewport = updateReader(initial, "f", {}, status);
  expect(readerMode(viewport, 40)).toBe("viewport");
  expect(updateReader(viewport, "a", {}, status)).toBe(viewport);
  const flow = updateReader(viewport, "f", {}, status);
  expect(readerMode(flow, 140)).toBe("flow");
  const stacked = updateReader(flow, "a", {}, status);
  expect(stacked.stacked).toBe(true);
  expect(updateReader(stacked, "a", {}, status).stacked).toBe(false);
});

it("recognizes SGR wheel ticks and consumes other mouse reports without scrolling", () => {
  expect(mouseWheelLines("\x1b[<64;3;11M")).toBe(-3);
  expect(mouseWheelLines("[<65;3;11M")).toBe(3);
  expect(mouseWheelLines("[<0;3;11M")).toBe(0);
  expect(mouseWheelLines("[<32;3;11M")).toBe(0);
  expect(mouseWheelLines("[<65;3;11m")).toBe(0);
  expect(mouseWheelLines("f")).toBeUndefined();
});

it("keeps apply tied to concrete winners and isolates multiline feedback editing", () => {
  let state = initialDecision(1, true);
  expect(state.apply).toBe(true);
  state = updateDecision(state, "", { downArrow: true }, 2);
  expect(state).toMatchObject({ choiceIndex: 2, apply: false });
  expect(updateDecision(state, " ", {}, 2).apply).toBe(false);
  state = updateDecision(state, "", { upArrow: true }, 2);
  expect(state.apply).toBe(true);
  state = updateDecision(state, "", { tab: true }, 2);
  state = updateDecision(state, "Use this.\nEmphasize 👩🏽‍💻", {}, 2, true);
  state = updateDecision(state, "", { backspace: true }, 2);
  state = updateDecision(state, "q", {}, 2);
  state = updateDecision(state, "", { return: true }, 2);
  state = updateDecision(state, "Second sentence.", {}, 2);
  state = updateDecision(state, "", { tab: true }, 2);
  expect(state).toMatchObject({ focus: "choices", feedback: "Use this.\nEmphasize q\nSecond sentence.", choiceIndex: 1 });
});

it("resolves the latest complete comparable run or the explicitly requested run", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "proser-compare-"));
  try {
    const old = ".proser/runs/readme/old";
    const newest = ".proser/runs/readme/new";
    const incomplete = ".proser/runs/readme/incomplete";
    const ranked = [1, 2].map((rank) => ({ rank, file: `candidate-${rank}.md` }));
    for (const [index, runDir] of [old, newest, incomplete].entries()) {
      const abs = path.join(root, runDir);
      await mkdir(abs, { recursive: true });
      await writeFile(path.join(abs, "review.json"), JSON.stringify({
        target: "README.md", timestamp: `2026-12-1${index + 1}T00:00:00Z`, ranked,
      }));
      await writeFile(path.join(abs, "candidate-1.md"), "# Draft");
      if (runDir !== incomplete) await writeFile(path.join(abs, "candidate-2.md"), "# Other draft");
    }
    expect((await resolveComparison(root)).run.runDir).toBe(newest);
    expect((await resolveComparison(root, old)).run.runDir).toBe(old);
    await expect(resolveComparison(root, incomplete)).rejects.toThrow("No multi-candidate draft run");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("exits from non-TTY compare with an actionable error before resolving runs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "proser-compare-cli-"));
  try {
    const errorPath = path.join(root, "stderr");
    const stderr = openSync(errorPath, "w");
    try {
      const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "compare", "missing-run"], {
        stdio: ["ignore", "ignore", stderr],
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
    } finally {
      closeSync(stderr);
    }
    expect(await readFile(errorPath, "utf8")).toContain("requires an interactive terminal");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
