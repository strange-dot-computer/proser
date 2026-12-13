import type { ReaderMode } from "./reader-mode.js";
import type { Key } from "ink";
import {
  buildDecisionChoices, type CompareViewMode, type DecisionChoice,
} from "./copy.js";
import { graphemes, jumpSection, terminalText } from "./reader.js";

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

export function mouseWheelLines(input: string): number | undefined {
  const report = /^(?:\x1b)?\[<(\d+);\d+;\d+([Mm])$/.exec(input);
  if (!report) return undefined;
  if (report[2] === "M") {
    if (report[1] === "64") return -3;
    if (report[1] === "65") return 3;
  }
  return 0;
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
  if (input === "a" && !key.ctrl) return mode === "flow" ? { ...state, stacked: !state.stacked } : state;
  if (mode === "viewport" && (key.tab || input === "v")) {
    return { ...state, viewOverride: readerView(state, status.columns) === "single" ? "side-by-side" : "single" };
  }
  if (input === "d" && !key.ctrl) return { ...state, lens: !state.lens };
  const option = /^[123]$/.test(input) ? Number(input) - 1 : undefined;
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

export interface DecisionState {
  choiceIndex: number;
  canApply: boolean;
  apply: boolean;
  focus: "choices" | "feedback";
  feedback: string;
  cursor: number;
}

export function initialDecision(active: number, canApply: boolean): DecisionState {
  return { choiceIndex: active, canApply, apply: canApply, focus: "choices", feedback: "", cursor: 0 };
}

function choose(state: DecisionState, choiceIndex: number, choices: DecisionChoice[]): DecisionState {
  const index = Math.max(0, Math.min(choices.length - 1, choiceIndex));
  return index === state.choiceIndex ? state : {
    ...state, choiceIndex: index, apply: state.canApply && choices[index].kind === "option",
  };
}

export function updateDecision(state: DecisionState, input: string, key: Partial<Key>, optionCount: number, paste = false): DecisionState {
  const choices = buildDecisionChoices(optionCount);
  if (key.tab && !paste) return { ...state, focus: state.focus === "choices" ? "feedback" : "choices" };
  if (state.focus === "choices" && !paste) {
    if (key.upArrow) return choose(state, state.choiceIndex - 1, choices);
    if (key.downArrow) return choose(state, state.choiceIndex + 1, choices);
    if (input === " ") return state.canApply && choices[state.choiceIndex].kind === "option"
      ? { ...state, apply: !state.apply } : state;
    if (!input || key.ctrl || key.meta) return state;
  }

  const feedback = state.feedback;
  const previous = () => [...graphemes.segment(feedback.slice(0, state.cursor))].at(-1)?.index ?? 0;
  const next = () => state.cursor + ([...graphemes.segment(feedback.slice(state.cursor))][0]?.segment.length ?? 0);
  const lineStart = state.cursor === 0 ? 0 : feedback.lastIndexOf("\n", state.cursor - 1) + 1;
  const lineEnd = feedback.indexOf("\n", state.cursor);
  const end = lineEnd < 0 ? feedback.length : lineEnd;
  if (!paste) {
    if (key.leftArrow) return { ...state, cursor: previous() };
    if (key.rightArrow) return { ...state, cursor: next() };
    if (key.home) return { ...state, cursor: lineStart };
    if (key.end) return { ...state, cursor: end };
    if (key.upArrow || key.downArrow) {
      const column = [...graphemes.segment(feedback.slice(lineStart, state.cursor))].length;
      if (key.upArrow && lineStart === 0 || key.downArrow && end === feedback.length) return state;
      const start = key.upArrow ? feedback.slice(0, lineStart - 1).lastIndexOf("\n") + 1 : end + 1;
      const stop = key.upArrow ? lineStart - 1 : feedback.indexOf("\n", start);
      const line = feedback.slice(start, stop < 0 ? feedback.length : stop);
      const offset = [...graphemes.segment(line)][column]?.index ?? line.length;
      return { ...state, cursor: start + offset };
    }
    if (key.backspace || key.delete) {
      const start = key.backspace ? previous() : state.cursor;
      const end = key.delete && !key.backspace ? next() : state.cursor;
      return { ...state, cursor: start, feedback: feedback.slice(0, start) + feedback.slice(end) };
    }
    if (key.ctrl || key.meta) return state;
  }
  const inserted = key.return ? "\n" : terminalText(input);
  return inserted ? {
    ...state,
    focus: "feedback",
    cursor: state.cursor + inserted.length,
    feedback: feedback.slice(0, state.cursor) + inserted + feedback.slice(state.cursor),
  } : state;
}
