import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { draftLabels, shuffleBlindOptions } from "../src/tui/blind-options.js";
import { resolveComparison } from "../src/tui/compare.js";
import { classifyDiff, jumpSection, layoutReader, parseReaderMarkdown, wrapWords } from "../src/tui/reader.js";
import { parseReaderModeFlags } from "../src/tui/reader-mode.js";
import { controlRegions, hitTest, layoutTextInput, lineRange, paneLineRegions, reviewDockLayout } from "../src/tui/review-layout.js";
import { cycleReviewFocus, deleteAnnotation, escapeReview, initialReview, mouseWheelLines, parseMouse, readerMode, readerPair, readerView, saveAnnotation, startAnnotation, updateReader, updateTextInput, verdicts } from "../src/tui/state.js";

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

it("blinds only A and B and offers only the two picks or a tie", () => {
  const order = shuffleBlindOptions(["First finalist", "Second finalist"], () => 0);
  expect(draftLabels([order[0], order[1]])).toEqual([
    { label: "Option A", markdown: "Second finalist" },
    { label: "Option B", markdown: "First finalist" },
  ]);
  expect(verdicts).toEqual(["A", "B", "tie"]);
});

it("chooses a responsive default, preserves manual view selection, and cycles options", () => {
  const initial = { active: 0, offset: 0, lens: false };
  const status = { columns: 109, optionCount: 2, viewport: 10, maxOffset: 35, sections: [0, 13] };
  expect(readerView(initial, 109)).toBe("single");
  expect(readerView(initial, 110)).toBe("side-by-side");
  const wide = updateReader(initial, "", { tab: true }, status);
  expect(readerView(wide, 70)).toBe("side-by-side");
  const second = updateReader(wide, "2", {}, status);
  expect(readerPair(second.active, 2, true)).toEqual([0, 1]);
  const first = updateReader(second, "", { rightArrow: true }, status);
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

  const status = { columns: 40, optionCount: 2, viewport: 10, maxOffset: 30, sections: [] };
  const initial = { active: 0, offset: 0, lens: false };
  const viewport = updateReader(initial, "f", {}, status);
  expect(readerMode(viewport, 40)).toBe("viewport");
  expect(updateReader(viewport, "s", {}, { ...status, columns: 110 })).toBe(viewport);
  const flow = updateReader(viewport, "f", {}, status);
  expect(readerMode(flow, 140)).toBe("flow");
  const stacked = updateReader(flow, "s", {}, status);
  expect(stacked.stacked).toBe(true);
  expect(updateReader(stacked, "s", {}, status).stacked).toBe(false);
});

it("recognizes SGR wheel ticks and consumes other mouse reports without scrolling", () => {
  expect(mouseWheelLines("\x1b[<64;3;11M")).toBe(-3);
  expect(mouseWheelLines("[<65;3;11M")).toBe(3);
  expect(mouseWheelLines("[<0;3;11M")).toBe(0);
  expect(mouseWheelLines("[<32;3;11M")).toBe(0);
  expect(mouseWheelLines("[<65;3;11m")).toBe(0);
  expect(mouseWheelLines("f")).toBeUndefined();
});

it("focuses feedback in IDE mode and cycles the dock in order", () => {
  const initial = initialReview(80);
  expect(initial).toMatchObject({ ide: true, focus: "feedback" });
  expect(initialReview(64).ide).toBe(false);
  expect(initialReview(120, "flow").ide).toBe(false);
  const annotation = { id: "1", option: "A" as const, startLine: 2, endLine: 3, quote: "Opening", note: "Punchy" };
  const withNote = { ...initial, annotations: [annotation] };
  const notes = cycleReviewFocus(withNote, false);
  const verdict = cycleReviewFocus(notes, false);
  const save = cycleReviewFocus(verdict, false);
  expect([notes.focus, verdict.focus, save.focus, cycleReviewFocus(save, false).focus])
    .toEqual(["annotations", "verdict", "save", "feedback"]);
  expect(cycleReviewFocus(withNote, true).focus).toBe("save");
  expect(escapeReview(escapeReview(initial))).toMatchObject({ ide: true, focus: "feedback" });
});

it("hit-tests controls and turns a same-pane line drag into an editable annotation", () => {
  const regions = [
    ...controlRegions(2, [{ label: "[Flow]", hit: { kind: "view", view: "flow" } }, { label: "[Diff]", hit: { kind: "diff" } }]),
    ...controlRegions(20, [{ label: "[A]", hit: { kind: "verdict", verdict: "A" } }, { label: "[Save review]", hit: { kind: "save" } }]),
    ...paneLineRegions(layoutReader(parseReaderMarkdown("one\ntwo"), parseReaderMarkdown("one\nother"), [
      { left: 0, right: 0, changed: false }, { left: 1, right: 1, changed: true },
    ], 20, 20, true).rows, 4, { left: "A", right: "B", leftWidth: 20, rightWidth: 20 }),
  ];
  const click = parseMouse("[<0;9;2m")!;
  expect(click.kind).toBe("release");
  expect(hitTest(regions, click.x, click.y)).toEqual({ kind: "diff" });
  expect(hitTest(regions, 2, 2)).toEqual({ kind: "view", view: "flow" });
  expect(hitTest(regions, 2, 20)).toEqual({ kind: "verdict", verdict: "A" });
  expect(hitTest(regions, 7, 20)).toEqual({ kind: "save" });
  const start = hitTest(regions, 25, 5);
  const end = hitTest(regions, 27, 4);
  const span = lineRange(start, end)!;
  expect(span).toEqual({ option: "B", startLine: 1, endLine: 2 });
  expect(lineRange(start, hitTest(regions, 10, 4))).toBeUndefined();
  const creating = startAnnotation(initialReview(80), { ...span, id: "new", quote: "one\nother", note: "Tighten." });
  const saved = saveAnnotation(creating);
  expect(saved).toMatchObject({ focus: "annotations", selected: 0, annotations: [{ option: "B", note: "Tighten." }] });
  const editing = startAnnotation(saved, { ...saved.annotations[0], note: "Keep." });
  expect(escapeReview(editing).annotations[0].note).toBe("Tighten.");
  const edited = saveAnnotation(editing);
  expect(edited.annotations).toMatchObject([{ id: "new", note: "Keep." }]);
  expect(deleteAnnotation(edited, 0)).toMatchObject({ annotations: [], focus: "feedback" });
});

it("preserves multiline feedback and handles Unicode backspace", () => {
  let state = updateTextInput({ feedback: "", cursor: 0 }, "Use this.\nEmphasize 👩🏽‍💻", {}, true);
  state = updateTextInput(state, "", { backspace: true });
  state = updateTextInput(state, "q", {});
  state = updateTextInput(state, "", { return: true });
  expect(state.feedback).toBe("Use this.\nEmphasize q\n");
});

it.each([
  ["Ink Delete flag", "", { delete: true }],
  ["raw DEL with Ink Delete flag", "\x7f", { delete: true }],
  ["raw DEL", "\x7f", {}],
  ["raw Backspace", "\x08", {}],
] as const)("deletes backward for %s", (_name, input, key) => {
  expect(updateTextInput({ feedback: "abc", cursor: 3 }, input, key)).toEqual({ feedback: "ab", cursor: 2 });
});

it("deletes forward with Ctrl+D without moving the cursor", () => {
  expect(updateTextInput({ feedback: "abc", cursor: 1 }, "d", { ctrl: true }))
    .toEqual({ feedback: "ac", cursor: 1 });
});

it.each([
  ["Option+Delete trims a word and trailing whitespace", "foo.bar  ", 9, "", { delete: true, meta: true }, "foo.", 4],
  ["Option+Backspace stops at the punctuation boundary", "foo.", 4, "", { backspace: true, meta: true }, "foo", 3],
  ["Ctrl+W at a newline joins only the adjacent lines", "foo\nbar", 4, "w", { ctrl: true }, "foobar", 3],
  ["raw Option+Delete preserves text after a mid-line cursor", "one β2_ two", 7, "\x1b\x7f", {}, "one  two", 4],
  ["raw Option+Backspace stops at the start of an indented line", "foo\n  ", 6, "\x1b\x08", {}, "foo\n", 4],
] as const)("%s", (_name, feedback, cursor, input, key, expected, offset) => {
  expect(updateTextInput({ feedback, cursor }, input, key)).toEqual({ feedback: expected, cursor: offset });
});

it("grows the annotation box with wrapped lines, then scrolls within the cap", () => {
  const options = { lines: 17, flow: false, ide: true, annotations: 0, composing: true, notice: false };
  const layout = (feedback: string, cursor = feedback.length) => {
    const budget = reviewDockLayout(options);
    const editor = layoutTextInput({ feedback, cursor }, 8, budget.noteLimit, true);
    return { editor, viewport: budget.viewportWithoutNote - editor.height };
  };
  expect(layout("abc")).toMatchObject({ editor: { height: 1, first: 0 }, viewport: 4 });
  expect(layout("abc def\nghi")).toMatchObject({ editor: { height: 3, first: 0 }, viewport: 2 });
  const overflow = layout("abc def\nghi\njkl\nmno");
  expect(overflow).toMatchObject({ editor: { height: 4, first: 1 }, viewport: 1 });
  expect(overflow.editor.rows.map(({ text }) => text.trim())).toEqual(["def", "ghi", "jkl", "mno"]);
  expect(layout("abc def\nghi\njkl\nmno", 0).editor.first).toBe(0);
  expect(reviewDockLayout({ ...options, lines: 13 }).noteLimit).toBe(1);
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
