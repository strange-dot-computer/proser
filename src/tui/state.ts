import type { HumanReviewAnnotation, HumanReviewVerdict } from "../types.js";
import type { ReaderMode } from "./reader-mode.js";
import type { Key } from "ink";
import {
  type CompareViewMode,
} from "./copy.js";
import { graphemes, jumpSection, terminalText } from "./reader.js";

import { layoutTextInput } from "./review-layout.js";

export interface ReaderState {
  viewOverride?: CompareViewMode;
  modeOverride?: ReaderMode;
  stacked?: boolean;
  active: number;
  offset: number;
  lens: boolean;
}

export function readerMode(state: Pick<ReaderState, "modeOverride">, columns: number): ReaderMode {
  return state.modeOverride ?? (columns < 65 ? "flow" : "viewport");
}

export function parseMouse(input: string) {
  const report = /^(?:\x1b)?\[<(\d+);(\d+);(\d+)([Mm])$/.exec(input);
  if (!report) return undefined;
  const button = Number(report[1]);
  const pressed = report[4] === "M";
  return {
    x: Number(report[2]), y: Number(report[3]),
    kind: button === 0 ? (pressed ? "press" : "release") : "other",
    wheel: pressed && button === 64 ? -3 : pressed && button === 65 ? 3 : 0,
  } as const;
}

export function mouseWheelLines(input: string): number | undefined {
  return parseMouse(input)?.wheel;
}

export function readerView(state: ReaderState, columns: number): CompareViewMode {
  return state.viewOverride ?? (columns >= 110 ? "side-by-side" : "single");
}

export function readerPair(active: number, count: number, sideBySide: boolean): [number, number] {
  if (sideBySide && count === 2) return [0, 1];
  return [active, (active + 1) % count];
}

type Status = {
  columns: number;
  optionCount: number;
  viewport: number;
  maxOffset: number;
  sections: number[];
};

export function updateReader(state: ReaderState, input: string, key: Partial<Key>, status: Status): ReaderState {
  const mode = readerMode(state, status.columns);
  if (input === "f" && !key.ctrl) {
    return { ...state, modeOverride: mode === "flow" ? "viewport" : "flow" };
  }
  if (input === "s" && !key.ctrl) {
    return mode === "flow" || readerView(state, status.columns) === "single" ? { ...state, stacked: !state.stacked } : state;
  }
  if (mode === "viewport" && (key.tab || input === "v")) {
    return { ...state, stacked: false, viewOverride: readerView(state, status.columns) === "single" ? "side-by-side" : "single" };
  }
  if (input === "d" && !key.ctrl) return { ...state, lens: !state.lens };
  const option = /^[123]$/.test(input) ? Number(input) - 1 : input === "a" ? 0 : input === "b" ? 1 : undefined;
  if (key.leftArrow || key.rightArrow || (option !== undefined && option < status.optionCount)) {
    const step = key.leftArrow ? -1 : 1;
    return { ...state, stacked: false, active: option ?? (state.active + step + status.optionCount) % status.optionCount };
  }

  if (mode === "flow") return state;
  let offset = Math.min(state.offset, status.maxOffset);
  const wheel = mouseWheelLines(input);
  if (wheel !== undefined) offset += wheel;
  else if (key.pageUp || (key.ctrl && input === "u")) offset -= status.viewport;
  else if (key.pageDown || (key.ctrl && input === "d")) offset += status.viewport;
  else if (key.upArrow || input === "k") offset--;
  else if (key.downArrow || input === "j") offset++;
  else if (input === "g" || key.home) offset = 0;
  else if (input === "G" || key.end) offset = status.maxOffset;
  else if (input === "[") offset = jumpSection(status.sections, offset, -1);
  else if (input === "]") offset = jumpSection(status.sections, offset, 1);
  return { ...state, offset: Math.max(0, Math.min(status.maxOffset, offset)) };
}

interface TextSnapshot {
  feedback: string;
  cursor: number;
}

export interface TextInput extends TextSnapshot {
  undo?: TextSnapshot[];
}

export type ReviewFocus = "feedback" | "annotations" | "verdict" | "skip" | "save";
export type AnnotationAnchor = Pick<HumanReviewAnnotation, "option" | "startLine" | "endLine" | "quote">;
export interface ReviewState {
  ide: boolean;
  focus: ReviewFocus;
  feedback: TextInput;
  annotations: HumanReviewAnnotation[];
  selected: number;
  verdict: HumanReviewVerdict | null;
  composer?: { annotation: HumanReviewAnnotation; input: TextInput };
}

export const verdicts = ["A", "B", "none"] as const;

export function initialReview(columns: number, mode?: ReaderMode): ReviewState {
  return {
    ide: columns >= 65 && mode !== "flow", focus: "feedback",
    feedback: { feedback: "", cursor: 0 }, annotations: [], selected: 0, verdict: null,
  };
}

export function cycleReviewFocus(state: ReviewState, backwards: boolean): ReviewState {
  const controls: ReviewFocus[] = ["feedback", ...(state.annotations.length ? ["annotations" as const] : []), "verdict", "skip", "save"];
  const index = controls.indexOf(state.focus);
  return { ...state, focus: controls[(index + (backwards ? -1 : 1) + controls.length) % controls.length] };
}

export function moveReviewVertically(state: ReviewState, step: -1 | 1, width: number): ReviewState {
  if (state.composer) return state;
  const last = state.annotations.length - 1;
  if (state.focus === "annotations") {
    if (step < 0 && state.selected === 0) return { ...state, focus: "feedback" };
    if (step > 0 && state.selected === last) return { ...state, focus: "verdict" };
    return { ...state, selected: Math.max(0, Math.min(last, state.selected + step)) };
  }
  if (state.focus === "verdict" || state.focus === "skip" || state.focus === "save") {
    if (step > 0) return state;
    return last >= 0 ? { ...state, focus: "annotations", selected: last } : { ...state, focus: "feedback" };
  }

  const { rows, cursorRow } = layoutTextInput(state.feedback, width, Infinity, true);
  const nextIndex = cursorRow + step;
  const target = rows[nextIndex];
  if (!target) {
    if (step < 0) return state;
    return last >= 0 ? { ...state, focus: "annotations", selected: 0 } : { ...state, focus: "verdict" };
  }

  const source = rows[cursorRow];
  const offset = Math.min(source.text.length, state.feedback.cursor - source.start);
  const column = [...graphemes.segment(source.text.slice(0, offset))].length;
  const segments = [...graphemes.segment(target.text)];
  const end = target.start + target.text.length;
  const cursor = target.start + (segments[column]?.index ??
    (rows[nextIndex + 1]?.start === end ? segments.at(-1)?.index ?? 0 : target.text.length));
  return { ...state, feedback: { ...state.feedback, cursor } };
}

export function escapeReview(state: ReviewState): ReviewState {
  return state.composer ? { ...state, composer: undefined, focus: state.annotations.length ? "annotations" : "feedback" }
    : { ...state, ide: !state.ide, focus: "feedback" };
}

export function startAnnotation(state: ReviewState, annotation: HumanReviewAnnotation): ReviewState {
  return { ...state, focus: "annotations", composer: {
    annotation, input: { feedback: annotation.note, cursor: annotation.note.length },
  } };
}

export function saveAnnotation(state: ReviewState): ReviewState {
  if (!state.composer?.input.feedback.trim()) return state;
  const annotation = { ...state.composer.annotation, note: state.composer.input.feedback };
  const annotations = [...state.annotations];
  const oldIndex = annotations.findIndex(({ id }) => id === annotation.id);
  const selected = oldIndex < 0 ? annotations.length : oldIndex;
  annotations[selected] = annotation;
  return { ...state, annotations, selected, composer: undefined, focus: "annotations" };
}

export function updateAnnotationInput(state: ReviewState, input: string, key: Partial<Key>): ReviewState {
  const composer = state.composer;
  if (!composer) return state;
  const newline = (key.return && (key.shift || key.meta)) || (key.ctrl && input === "j") ||
    input === "\n" || input === "\x1b\r" || /^(?:\x1b)?\[(?:13;[23]u|27;[23];13~)$/.test(input);
  if (!newline && !key.ctrl && (key.return || input === "\r")) return saveAnnotation(state);
  const updated = newline
    ? updateTextInput(composer.input, "", { return: true })
    : updateTextInput(composer.input, input, key);
  return { ...state, composer: { ...composer, input: updated } };
}

export function deleteAnnotation(state: ReviewState, index: number): ReviewState {
  const annotations = state.annotations.filter((_, i) => i !== index);
  return {
    ...state, annotations, composer: state.composer?.annotation.id === state.annotations[index]?.id ? undefined : state.composer,
    selected: Math.max(0, Math.min(index, annotations.length - 1)), focus: annotations.length ? "annotations" : "feedback",
  };
}

function wordBoundary(feedback: string, cursor: number, lineLimit: number, step: -1 | 1): number {
  if (cursor === lineLimit) {
    return feedback[cursor - (step < 0 ? 1 : 0)] === "\n" ? cursor + step : cursor;
  }
  const line = step < 0 ? feedback.slice(lineLimit, cursor) : feedback.slice(cursor, lineLimit);
  const segments = [...graphemes.segment(line)].map(({ segment }) => segment);
  if (step < 0) segments.reverse();
  const space = (segment: string) => /^[ \t]/.test(segment);
  const word = (segment: string) => /^[\p{L}\p{N}_]/u.test(segment);
  let index = 0;
  let distance = 0;
  while (index < segments.length && space(segments[index])) distance += segments[index++].length;
  if (index < segments.length) {
    const isWord = word(segments[index]);
    while (index < segments.length && !space(segments[index]) && word(segments[index]) === isWord) {
      distance += segments[index++].length;
    }
  }
  return cursor + step * distance;
}

export function isSubmitShortcut(input: string, key: Partial<Key>, inComposer = false): boolean {
  return Boolean((key.ctrl && key.return) || /^(?:\x1b)?\[(?:13;5[u~]|27;5;13~)$/.test(input) ||
    (key.ctrl && input.toLowerCase() === "s") || (!inComposer &&
    ((key.ctrl && input.toLowerCase() === "j") || (input === "\n" && !key.return && !key.shift && !key.meta))));
}

export function updateTextInput(state: TextInput, input: string, key: Partial<Key>, paste = false): TextInput {
  const { feedback, cursor, undo = [] } = state;
  const move = (position: number) => position === cursor ? state : { ...state, cursor: position };
  const edit = (start: number, end: number, inserted = ""): TextInput => {
    if (start === end && !inserted) return state;
    return {
      cursor: start + inserted.length,
      feedback: feedback.slice(0, start) + inserted + feedback.slice(end),
      undo: [...undo.slice(-49), { feedback, cursor }],
    };
  };

  if (!paste) {
    const control = (letter: string) => key.ctrl && input === letter;
    const meta = (letter: string) => (key.meta && input === letter) || input === `\x1b${letter}`;
    if (control("_") || control("z") || control("\x7f") || input === "\x1f" || (key.super && input === "z")) {
      const snapshot = undo.at(-1);
      return snapshot ? { ...snapshot, ...(undo.length > 1 ? { undo: undo.slice(0, -1) } : {}) } : state;
    }

    const lineStart = cursor === 0 ? 0 : feedback.lastIndexOf("\n", cursor - 1) + 1;
    const newline = feedback.indexOf("\n", cursor);
    const lineEnd = newline < 0 ? feedback.length : newline;
    const backwardWord = () => wordBoundary(feedback, cursor, lineStart, -1);
    const forwardWord = () => wordBoundary(feedback, cursor, lineEnd, 1);

    if (key.upArrow && key.super) return move(0);
    if (key.downArrow && key.super) return move(feedback.length);
    if (key.home || (key.leftArrow && key.super) || control("a")) return move(lineStart);
    if (key.end || (key.rightArrow && key.super) || control("e")) return move(lineEnd);

    const wordModifier = key.meta || key.ctrl;
    if ((key.leftArrow && wordModifier) || meta("b") || /^(?:\x1b)?\[1;[35]D$/.test(input)) return move(backwardWord());
    if ((key.rightArrow && wordModifier) || meta("f") || /^(?:\x1b)?\[1;[35]C$/.test(input)) return move(forwardWord());

    const previous = () => [...graphemes.segment(feedback.slice(0, cursor))].at(-1)?.index ?? 0;
    const next = () => cursor + (graphemes.segment(feedback.slice(cursor))[Symbol.iterator]().next().value?.segment.length ?? 0);
    if (key.leftArrow) return move(previous());
    if (key.rightArrow) return move(next());
    if (key.upArrow || key.downArrow) {
      const column = [...graphemes.segment(feedback.slice(lineStart, cursor))].length;
      if (key.upArrow && lineStart === 0 || key.downArrow && lineEnd === feedback.length) return state;
      const start = key.upArrow ? feedback.slice(0, lineStart - 1).lastIndexOf("\n") + 1 : lineEnd + 1;
      const stop = key.upArrow ? lineStart - 1 : feedback.indexOf("\n", start);
      const line = feedback.slice(start, stop < 0 ? feedback.length : stop);
      const offset = [...graphemes.segment(line)][column]?.index ?? line.length;
      return move(start + offset);
    }

    const backward = key.backspace || key.delete;
    if ((backward && key.super) || control("u")) {
      const start = cursor === lineStart && lineStart > 0 ? lineStart - 1 : lineStart;
      return edit(start, cursor);
    }
    if (control("k")) return edit(cursor, cursor === lineEnd && newline >= 0 ? lineEnd + 1 : lineEnd);
    if ((backward && key.meta) || control("w") || input === "\x1b\x7f" || input === "\x1b\x08") {
      return edit(backwardWord(), cursor);
    }
    if (meta("d")) return edit(cursor, forwardWord());
    if (backward || input === "\x7f" || input === "\x08") return edit(previous(), cursor);
    if (control("d")) return edit(cursor, next());
    if (key.ctrl || key.meta || key.super || /^(?:\x1b)?\[[0-9;:<=>?]*[@-~]$/.test(input)) return state;
  }

  return edit(cursor, cursor, key.return ? "\n" : terminalText(input));
}
