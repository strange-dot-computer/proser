import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { draftLabels, shuffleBlindOptions } from "../src/tui/blind-options.js";
import { COMPARE_REVIEW_COPY, formatVerdictRadio } from "../src/tui/copy.js";
import { resolveComparison, runCompare } from "../src/tui/compare.js";
import { runComparison, type ComparisonScreen } from "../src/tui/comparison.js";
import { runInteractiveEvalBlind } from "../src/tui/eval-blind.js";
import { loadHumanReview } from "../src/workspace/human-review.js";
import { classifyDiff, jumpSection, layoutReader, parseReaderMarkdown, wrapWords } from "../src/tui/reader.js";
import { parseReaderModeFlags } from "../src/tui/reader-mode.js";
import { controlRegions, hitTest, layoutFormActions, layoutTextInput, lineRange, paneLineRegions, reviewDockLayout } from "../src/tui/review-layout.js";
import { cycleReviewFocus, deleteAnnotation, escapeReview, initialReview, moveReviewVertically, mouseWheelLines, parseMouse, readerMode, readerPair, readerView, saveAnnotation, startAnnotation, updateAnnotationInput, updateReader, updateTextInput, verdicts, isSubmitShortcut } from "../src/tui/state.js";

vi.mock("../src/tui/comparison.js", () => ({ runComparison: vi.fn() }));

function roundScreen(screen: ComparisonScreen) {
  if (!("options" in screen)) throw new Error("Expected a blind round before reveal.");
  return screen;
}

async function withComparisonRun(count: number, exercise: (repo: string, runDir: string) => Promise<void>) {
  const repo = await mkdtemp(path.join(os.tmpdir(), "proser-compare-"));
  const runDir = ".proser/state/runs/readme/review";
  try {
    await mkdir(path.join(repo, runDir), { recursive: true });
    const ranked = Array.from({ length: count }, (_, index) => ({
      rank: index + 1, file: `candidate-${index + 1}.md`, model: `model-${index + 1}`, source: "writer", average: 4,
    }));
    await writeFile(path.join(repo, "README.md"), "Unchanged");
    await writeFile(path.join(repo, runDir, "review.json"), JSON.stringify({ target: "README.md", ranked }));
    for (const { file, rank } of ranked) await writeFile(path.join(repo, runDir, file), `# Draft ${rank}`);
    await exercise(repo, runDir);
  } finally {
    vi.mocked(runComparison).mockReset();
    await rm(repo, { recursive: true, force: true });
  }
}

it("advances the winning draft into another blind round and reveals both votes at the end", async () => {
  await withComparisonRun(3, async (repo, runDir) => {
    vi.mocked(runComparison).mockImplementationOnce(async ({ screen }) => {
      const first = roundScreen(screen);
      expect(first.indicator).toBe("Round 1 of 2");
      const winner = first.options[0].markdown;
      const next = roundScreen(await first.onSubmit({ winner: "A", feedback: "First round", annotations: [] }));
      expect(next.indicator).toBe("Round 2 of 2");
      expect(next.options.map(({ label }) => label)).toEqual(["Option A", "Option B"]);
      expect(next.options.map(({ markdown }) => markdown).sort()).toEqual([winner, "# Draft 3"].sort());
      const pick = next.options[0].markdown === "# Draft 3" ? "A" : "B";
      const final = await next.onSubmit({ winner: pick, feedback: "", annotations: [] });
      expect(final).toMatchObject({
        rounds: [{ title: "Round 1" }, { title: "Round 2", agreement: "Overrode judge" }],
        confirmation: "Review saved (no files modified).",
      });
      if (!("rounds" in final)) throw new Error("Expected the final reveal.");
      expect(final.rounds[1].rows.join("\n")).toContain("Candidate 3 | model-3 | writer | judge 4.0/5 | [Your pick]");
      expect(await loadHumanReview(repo, runDir)).toMatchObject({
        feedback: "First round", followUpRounds: [{ feedback: "", winningCandidateRank: 3 }],
      });
      return "next";
    });
    await runCompare(repo);
    expect(runComparison).toHaveBeenCalledTimes(1);
    expect(await readFile(path.join(repo, "README.md"), "utf8")).toBe("Unchanged");
  });
});

it("resumes a tied first round at round two and reveals only the prior vote after Skip", async () => {
  await withComparisonRun(3, async (repo, runDir) => {
    vi.mocked(runComparison).mockImplementationOnce(async ({ screen }) => {
      await roundScreen(screen).onSubmit({ winner: "tie", feedback: "", annotations: [] });
      return "quit";
    }).mockImplementationOnce(async ({ screen }) => {
      const round = roundScreen(screen);
      expect(round.indicator).toBe("Round 2 of 2");
      expect(round.options.map(({ markdown }) => markdown).sort()).toEqual(["# Draft 1", "# Draft 3"]);
      expect(await round.onSkip()).toMatchObject({
        rounds: [{ title: "Round 1", rows: expect.arrayContaining(["Your pick: Tie"]) }],
      });
      return "next";
    }).mockImplementationOnce(async ({ screen }) => {
      expect(screen).toMatchObject({ rounds: [{ title: "Round 1" }] });
      return "next";
    });
    await runCompare(repo);
    await runCompare(repo);
    await runCompare(repo);
    expect(await loadHumanReview(repo, runDir)).toMatchObject({ winner: "tie", followUpSkipped: true });
  });
});

it.each([2, 3])("skips a %i-candidate run before any vote without writing a review", async (count) => {
  await withComparisonRun(count, async (repo, runDir) => {
    vi.mocked(runComparison).mockImplementationOnce(async ({ screen }) => {
      expect(await roundScreen(screen).onSkip()).toBeUndefined();
      return "next";
    });
    await runCompare(repo);
    expect(await loadHumanReview(repo, runDir)).toBeNull();
  });
});

it("checkpoints an eval blind Skip and advances to the next battle", async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), "proser-eval-blind-"));
  try {
    const battles = ["first", "second"].map((id) => ({
      id, fixtureId: id, a: { draft: "A", label: "Model A" }, b: { draft: "B", label: "Model B" }, judgment: { winner: "A" },
    }));
    await writeFile(path.join(repo, "summary.json"), JSON.stringify({ battles }));
    vi.mocked(runComparison).mockImplementationOnce(async ({ screen, target }) => {
      expect(target).toBe("first");
      expect(await roundScreen(screen).onSkip()).toBeUndefined();
      return "next";
    }).mockImplementationOnce(async ({ target }) => {
      expect(target).toBe("second");
      expect(JSON.parse(await readFile(path.join(repo, "blind-reviews.json"), "utf8")))
        .toMatchObject([{ battleId: "first", human: "skip", note: "" }]);
      return "quit";
    });
    expect(await runInteractiveEvalBlind(repo)).toMatchObject({ reviewed: 0 });
    expect(runComparison).toHaveBeenCalledTimes(2);
  } finally {
    vi.mocked(runComparison).mockReset();
    await rm(repo, { recursive: true, force: true });
  }
});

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
  expect(verdicts).toEqual(["A", "B", "none"]);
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
  const skip = cycleReviewFocus(verdict, false);
  const save = cycleReviewFocus(skip, false);
  expect([notes.focus, verdict.focus, skip.focus, save.focus, cycleReviewFocus(save, false).focus])
    .toEqual(["annotations", "verdict", "skip", "save", "feedback"]);
  expect(cycleReviewFocus(withNote, true).focus).toBe("save");
  expect(escapeReview(escapeReview(initial))).toMatchObject({ ide: true, focus: "feedback" });
});

it("hit-tests controls and turns a same-pane line drag into an editable annotation", () => {
  const regions = [
    ...controlRegions(2, [{ label: "[Flow]", hit: { kind: "view", view: "flow" } }, { label: "[Diff]", hit: { kind: "diff" } }]),
    ...controlRegions(20, [{ label: formatVerdictRadio("A", false), hit: { kind: "verdict", verdict: "A" } }, { label: COMPARE_REVIEW_COPY.submit, hit: { kind: "save" } }]),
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
  expect(updateTextInput({ feedback: "abc", cursor: 3 }, input, key)).toMatchObject({ feedback: "ab", cursor: 2 });
});

it("deletes forward with Ctrl+D without moving the cursor", () => {
  expect(updateTextInput({ feedback: "abc", cursor: 1 }, "d", { ctrl: true }))
    .toMatchObject({ feedback: "ac", cursor: 1 });
});

it.each([
  ["Option+Delete trims a word and trailing whitespace", "foo.bar  ", 9, "", { delete: true, meta: true }, "foo.", 4],
  ["Option+Backspace stops at the punctuation boundary", "foo.", 4, "", { backspace: true, meta: true }, "foo", 3],
  ["Ctrl+W at a newline joins only the adjacent lines", "foo\nbar", 4, "w", { ctrl: true }, "foobar", 3],
  ["raw Option+Delete preserves text after a mid-line cursor", "one β2_ two", 7, "\x1b\x7f", {}, "one  two", 4],
  ["raw Option+Backspace stops at the start of an indented line", "foo\n  ", 6, "\x1b\x08", {}, "foo\n", 4],
] as const)("%s", (_name, feedback, cursor, input, key, expected, offset) => {
  expect(updateTextInput({ feedback, cursor }, input, key)).toMatchObject({ feedback: expected, cursor: offset });
});

it.each([
  ["Esc+b skips spaces and traverses a word", 9, "\x1bb", {}, 4],
  ["Esc+f traverses a punctuation run", 3, "\x1bf", {}, 4],
  ["Option+Left stops at punctuation", 4, "", { leftArrow: true, meta: true }, 3],
  ["Option+Right passes the next word", 4, "", { rightArrow: true, meta: true }, 7],
  ["raw Option+Left", 9, "\x1b[1;3D", {}, 4],
  ["Ink's stripped Ctrl+Right", 0, "[1;5C", {}, 3],
  ["Ctrl+Left crosses only the adjacent newline", 10, "", { leftArrow: true, ctrl: true }, 9],
  ["decoded Meta+f", 3, "f", { meta: true }, 4],
  ["decoded Meta+b", 9, "b", { meta: true }, 4],
] as const)("%s", (_name, cursor, input, key, expected) => {
  expect(updateTextInput({ feedback: "foo.bar  \nnext", cursor }, input, key).cursor).toBe(expected);
});

it.each([
  ["Ctrl+A", "a", { ctrl: true }, 4],
  ["Ctrl+E", "e", { ctrl: true }, 7],
  ["Cmd+Left", "", { super: true, leftArrow: true }, 4],
  ["Cmd+Right", "", { super: true, rightArrow: true }, 7],
  ["Cmd+Up", "", { super: true, upArrow: true }, 0],
  ["Cmd+Down", "", { super: true, downArrow: true }, 11],
] as const)("%s moves to the requested text boundary", (_name, input, key, expected) => {
  expect(updateTextInput({ feedback: "one\ntwo\nend", cursor: 5 }, input, key).cursor).toBe(expected);
});

it.each([
  ["Ctrl+U", 6, "u", { ctrl: true }, "one\no.foo\nend", 4],
  ["Cmd+Delete at column zero joins lines", 4, "", { super: true, delete: true }, "onetwo.foo\nend", 3],
  ["Ctrl+K", 7, "k", { ctrl: true }, "one\ntwo\nend", 7],
  ["Ctrl+K at the line end joins lines", 11, "k", { ctrl: true }, "one\ntwo.fooend", 11],
  ["Option+D removes only the punctuation run", 7, "d", { meta: true }, "one\ntwofoo\nend", 7],
  ["raw Esc+d deletes ahead from mid-word", 5, "\x1bd", {}, "one\nt.foo\nend", 5],
] as const)("%s", (_name, cursor, input, key, feedback, nextCursor) => {
  expect(updateTextInput({ feedback: "one\ntwo.foo\nend", cursor }, input, key))
    .toMatchObject({ feedback, cursor: nextCursor });
});

it("undoes edits across cursor moves and bounds the saved snapshots", () => {
  const original = { feedback: "one two", cursor: 4 };
  const deleted = updateTextInput(original, "d", { meta: true });
  const typed = updateTextInput(deleted, "new", {});
  const moved = updateTextInput(typed, "a", { ctrl: true });
  const undone = updateTextInput(moved, "_", { ctrl: true });
  expect(undone).toMatchObject({ feedback: "one ", cursor: 4 });
  expect(updateTextInput(undone, "z", { super: true })).toEqual(original);

  let state = original;
  for (let i = 0; i < 60; i++) state = updateTextInput(state, "x", {});
  expect(state).toHaveProperty("undo.length", 50);
  expect(updateTextInput(state, "z", { ctrl: true }).feedback).toHaveLength(original.feedback.length + 59);
});

it("grows the annotation box with wrapped lines, then scrolls within the cap", () => {
  const options = { lines: 10, flow: false, ide: true, annotations: 0, composing: true, notice: false };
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
  expect(reviewDockLayout({ ...options, lines: 7 }).noteLimit).toBe(1);
});

it("gives the annotation composer the dock until Esc cancels or Enter saves", () => {
  const annotation = { id: "a", option: "A" as const, startLine: 2, endLine: 3, quote: "Draft", note: "Original" };
  const initial = {
    ...initialReview(80), annotations: [annotation], verdict: "B" as const,
    feedback: { feedback: "Shared note", cursor: 11 },
  };
  const layout = (state: typeof initial | ReturnType<typeof initialReview>) => reviewDockLayout({
    lines: 15, flow: false, ide: state.ide, annotations: state.annotations.length,
    composing: Boolean(state.composer), notice: true,
  });
  const editing = updateAnnotationInput(startAnnotation(initial, annotation), " edited", {});
  const modal = layout(editing);
  expect(modal).toMatchObject({
    dock: "composer", showViewControls: false, feedbackHeight: 0, annotationCount: 0, hasAnnotations: false,
  });
  expect(modal.viewportWithoutNote - modal.noteLimit).toBeGreaterThan(0);

  const canceled = escapeReview(editing);
  const saved = updateAnnotationInput(editing, "", { return: true });
  for (const state of [canceled, saved]) {
    expect(layout(state)).toMatchObject({
      dock: "review", showViewControls: true, feedbackHeight: 2, annotationCount: 1, hasAnnotations: true,
    });
    expect(state).toMatchObject({ feedback: initial.feedback, verdict: initial.verdict });
  }
  expect(canceled.annotations[0].note).toBe("Original");
  expect(saved.annotations[0].note).toBe("Original edited");
});

it("moves vertically between wrapped feedback, annotations, and verdict controls", () => {
  const initial = initialReview(80);
  const annotations = ["first", "last"].map((id) => ({
    id, option: "A" as const, startLine: 1, endLine: 1, quote: "Draft", note: id,
  }));
  const top = { ...initial, focus: "annotations" as const, annotations };
  expect(moveReviewVertically(top, -1, 80).focus).toBe("feedback");
  const inside = moveReviewVertically({ ...top, focus: "feedback", feedback: { feedback: "first\nsecond", cursor: 2 } }, 1, 80);
  expect(inside).toMatchObject({ focus: "feedback", feedback: { cursor: 8 } });
  const wrapped = moveReviewVertically({ ...initial, feedback: { feedback: "alpha beta", cursor: 2 } }, 1, 9);
  expect(wrapped).toMatchObject({ focus: "feedback", feedback: { cursor: 8 } });
  expect(moveReviewVertically(inside, 1, 80)).toMatchObject({ focus: "annotations", selected: 0 });
  expect(moveReviewVertically(top, 1, 80)).toMatchObject({ focus: "annotations", selected: 1 });
  expect(moveReviewVertically({ ...top, selected: 1 }, 1, 80).focus).toBe("verdict");
  for (const focus of ["verdict", "save"] as const) {
    expect(moveReviewVertically({ ...top, focus }, -1, 80)).toMatchObject({ focus: "annotations", selected: 1 });
    expect(moveReviewVertically({ ...initial, focus }, -1, 80).focus).toBe("feedback");
  }
  expect(moveReviewVertically(initial, 1, 80).focus).toBe("verdict");
});

it.each([
  ["Ink Shift+Enter", "", { return: true, shift: true }],
  ["Kitty Shift+Enter", "\x1b[13;2u", {}],
  ["xterm Shift+Enter", "\x1b[27;2;13~", {}],
  ["xterm Shift+Enter as delivered by Ink", "[27;2;13~", {}],
  ["Ink Option+Enter", "", { return: true, meta: true }],
  ["Ctrl+J", "j", { ctrl: true }],
  ["raw LF", "\n", {}],
] as const)("%s adds an annotation line before plain Enter saves", (_label, input, key) => {
  const opened = startAnnotation(initialReview(80), {
    id: "a", option: "A", startLine: 1, endLine: 1, quote: "Draft", note: "one",
  });
  const editing = updateAnnotationInput(opened, input, key);
  expect(editing.composer?.input.feedback).toBe("one\n");
  const saved = updateAnnotationInput(updateAnnotationInput(editing, "two", {}), "", { return: true });
  expect(saved.composer).toBeUndefined();
  expect(saved.annotations[0].note).toBe("one\ntwo");
});

it("marks the picked verdict as a radio option without shifting click targets", () => {
  const layout = (picked: "A" | "B" | "none") => controlRegions(1, verdicts.map((verdict) => ({
    label: formatVerdictRadio(verdict, verdict === picked), hit: { kind: "verdict", verdict },
  })));
  expect(formatVerdictRadio("A", true)).toBe("(●) A");
  expect(formatVerdictRadio("tie", false)).toBe("( ) Tie");
  expect(layout("A")).toEqual(layout("B"));
  expect(hitTest(layout("none"), 8, 1)).toEqual({ kind: "verdict", verdict: "B" });
});

it("hit-tests the rendered right edge of form actions, including after wrapping", () => {
  const cancel = { label: "[ Cancel Esc ]", hit: { kind: "cancelAnnotation" as const } };
  const saveNote = { label: "[ Save ↵ ]", hit: { kind: "saveAnnotation" as const } };
  const save = { label: COMPARE_REVIEW_COPY.submit, hit: { kind: "save" as const } };
  const verdict = { label: formatVerdictRadio("A", false), hit: { kind: "verdict" as const, verdict: "A" as const } };

  const composer = layoutFormActions(10, 50, [], [cancel, saveNote]).flat();
  expect(hitTest(composer, 26, 10)).toEqual(cancel.hit);
  expect(hitTest(composer, 40, 10)).toBeUndefined();
  expect(hitTest(composer, 41, 10)).toEqual(saveNote.hit);
  expect(hitTest(composer, 50, 10)).toEqual(saveNote.hit);

  const wrappedComposer = layoutFormActions(10, 17, [], [cancel, saveNote]).flat();
  expect(hitTest(wrappedComposer, 17, 10)).toEqual(cancel.hit);
  expect(hitTest(wrappedComposer, 17, 11)).toEqual(saveNote.hit);

  const wide = layoutFormActions(12, 50, [verdict], [save]).flat();
  expect(hitTest(wide, 1, 12)).toEqual(verdict.hit);
  expect(hitTest(wide, 33, 12)).toBeUndefined();
  expect(hitTest(wide, 34, 12)).toEqual(save.hit);
  expect(hitTest(wide, 50, 12)).toEqual(save.hit);

  const skip = { label: COMPARE_REVIEW_COPY.skip, hit: { kind: "skip" as const } };
  const actions = layoutFormActions(12, 50, [verdict], [skip, save], 2).flat();
  expect(hitTest(actions, 24, 12)).toEqual(skip.hit);
  expect(hitTest(actions, 31, 12)).toEqual(skip.hit);
  expect(hitTest(actions, 32, 12)).toBeUndefined();
  expect(hitTest(actions, 33, 12)).toBeUndefined();
  expect(hitTest(actions, 34, 12)).toEqual(save.hit);

  const narrow = layoutFormActions(12, 17, [verdict], [save]).flat();
  expect(hitTest(narrow, 17, 12)).toBeUndefined();
  expect(hitTest(narrow, 3, 13)).toEqual(save.hit);
  expect(hitTest(narrow, 17, 13)).toEqual(save.hit);
});

it("resolves the latest complete comparable run or the explicitly requested run", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "proser-compare-"));
  try {
    const old = ".proser/state/runs/readme/old";
    const newest = ".proser/state/runs/readme/new";
    const incomplete = ".proser/state/runs/readme/incomplete";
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

it("recognizes terminal submit shortcuts without inserting escape sequences", () => {
  expect(isSubmitShortcut("\x1b[27;5;13~", {}, true)).toBe(true);
  expect(isSubmitShortcut("\n", {}, true)).toBe(false);
  expect(updateTextInput({ feedback: "", cursor: 0 }, "[27;5;14~", {})).toEqual({ feedback: "", cursor: 0 });
});
