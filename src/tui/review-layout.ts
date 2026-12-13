import stringWidth from "string-width";
import type { HumanReviewAnnotation, HumanReviewVerdict } from "../types.js";
import type { CompareViewMode } from "./copy.js";
import { wrapRanges, type ReaderRow } from "./reader.js";
import type { TextInput } from "./state.js";
import type { ReaderMode } from "./reader-mode.js";

export type View = CompareViewMode | ReaderMode;
export type ReviewHit =
  | { kind: "view"; view: View }
  | { kind: "diff" | "skip" | "save" | "feedback" | "note" | "saveAnnotation" | "cancelAnnotation" }
  | { kind: "verdict"; verdict: HumanReviewVerdict }
  | { kind: "edit" | "delete"; index: number }
  | { kind: "line"; option: HumanReviewAnnotation["option"]; line: number };

export interface HitRegion {
  x: number;
  y: number;
  width: number;
  height?: number;
  hit: ReviewHit;
}

export function controlRegions(y: number, controls: { label: string; hit: ReviewHit }[], x = 1, gap = 1): HitRegion[] {
  return controls.map(({ label, hit }) => {
    const width = stringWidth(label);
    const region = { x, y, width, hit };
    x += width + gap;
    return region;
  });
}

interface FormControl {
  label: string;
  hit: ReviewHit;
  active?: boolean;
}

export function layoutFormActions(y: number, columns: number, left: FormControl[], right: FormControl[], rightGap = 1) {
  const rowWidth = (items: FormControl[], gap = 1) =>
    items.reduce((width, { label }) => width + stringWidth(label), 0) + Math.max(0, items.length - 1) * gap;
  const wrap = (items: FormControl[], gap = 1) => {
    const rows: FormControl[][] = [];
    for (const item of items) {
      const row = rows.at(-1);
      if (row && rowWidth(row, gap) + gap + stringWidth(item.label) <= columns) row.push(item);
      else rows.push([item]);
    }
    return rows;
  };
  const rows = left.length && right.length && rowWidth(left) + 1 + rowWidth(right, rightGap) <= columns
    ? [{ left, right }]
    : [...wrap(left).map((items) => ({ left: items, right: [] })), ...wrap(right, rightGap).map((items) => ({ left: [], right: items }))];

  return rows.map((row, index) => [
    ...controlRegions(y + index, row.left).map((region, i) => ({ ...row.left[i], ...region })),
    ...controlRegions(y + index, row.right, Math.max(1, columns - rowWidth(row.right, rightGap) + 1), rightGap)
      .map((region, i) => ({ ...row.right[i], ...region })),
  ].map((control) => ({ ...control, width: Math.min(control.width, columns - control.x + 1) })));
}

export function hitTest(regions: HitRegion[], x: number, y: number): ReviewHit | undefined {
  return regions.find((region) => x >= region.x && x < region.x + region.width &&
    y >= region.y && y < region.y + (region.height ?? 1))?.hit;
}

export function paneLineRegions(rows: ReaderRow[], top: number, panes: {
  left: "A" | "B";
  right?: "A" | "B";
  leftWidth: number;
  rightWidth: number;
}): HitRegion[] {
  return rows.flatMap(({ left, right }, index) => {
    const y = top + index;
    const hits: HitRegion[] = [];
    if (left) hits.push({ x: 1, y, width: panes.leftWidth, hit: { kind: "line", option: panes.left, line: left.lineNumber } });
    if (right && panes.right) hits.push({
      x: panes.leftWidth + 4, y, width: panes.rightWidth, hit: { kind: "line", option: panes.right, line: right.lineNumber },
    });
    return hits;
  });
}

export function lineRange(start: ReviewHit | undefined, end: ReviewHit | undefined) {
  if (start?.kind !== "line" || end?.kind !== "line" || start.option !== end.option) return undefined;
  return { option: start.option, startLine: Math.min(start.line, end.line), endLine: Math.max(start.line, end.line) };
}

export function layoutTextInput(input: TextInput, width: number, limit: number, grow: boolean, focused = true) {
  let offset = 0;
  const rows = input.feedback.split("\n").flatMap((line) => {
    const startOffset = offset;
    offset += line.length + 1;
    return wrapRanges(line, Math.max(1, width - 3)).map(({ start, end }) => ({
      text: line.slice(start, end), start: startOffset + start,
    }));
  });
  const height = grow ? Math.min(limit, rows.length) : limit;
  const cursorRow = Math.max(0, rows.findLastIndex((row) => row.start <= input.cursor));
  const first = focused ? Math.max(0, cursorRow - height + 1) : 0;
  return { height, first, cursorRow, rows: rows.slice(first, first + height) };
}

export function reviewDockLayout(options: {
  lines: number;
  flow: boolean;
  ide: boolean;
  annotations: number;
  composing: boolean;
  notice: boolean;
  extraActionRows?: number;
}) {
  const { lines, flow, ide, annotations, composing, notice } = options;
  const dock = composing ? "composer" : ide ? "review" : "closed";
  const showViewControls = dock !== "composer";
  const showCanvas = !flow || dock === "composer";
  const hasAnnotations = dock === "review" && annotations > 0;
  const headerAndHintRows = 2 + Number(showViewControls) + Number(showCanvas);
  const dockRows = dock === "composer" ? 2 : dock === "review" ? 2 + Number(hasAnnotations) + Number(notice) : 0;
  const available = Math.max(0, lines - headerAndHintRows - dockRows - (options.extraActionRows ?? 0));
  const canvasReserve = Number(showCanvas);
  const feedbackHeight = dock === "review" ? Math.max(1, Math.min(flow ? 4 : 2, available - canvasReserve)) : 0;
  const annotationCount = hasAnnotations ? Math.max(0, Math.min(annotations, 3, available - feedbackHeight - canvasReserve)) : 0;
  const remaining = available - feedbackHeight - annotationCount;
  const noteLimit = dock === "composer" ? Math.max(1, Math.min(4, remaining - canvasReserve)) : 0;
  return {
    dock, showViewControls, showCanvas, feedbackHeight, annotationCount, hasAnnotations, noteLimit,
    viewportWithoutNote: showCanvas ? remaining : 0,
  };
}
