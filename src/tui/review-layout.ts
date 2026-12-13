import stringWidth from "string-width";
import type { HumanReviewAnnotation, HumanReviewVerdict } from "../types.js";
import type { CompareViewMode } from "./copy.js";
import { wrapRanges, type ReaderRow } from "./reader.js";
import type { TextInput } from "./state.js";
import type { ReaderMode } from "./reader-mode.js";

export type View = CompareViewMode | ReaderMode;
export type ReviewHit =
  | { kind: "view"; view: View }
  | { kind: "diff" | "save" | "feedback" | "note" | "saveAnnotation" | "cancelAnnotation" }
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

export function controlRegions(y: number, controls: { label: string; hit: ReviewHit }[], x = 1): HitRegion[] {
  return controls.map(({ label, hit }) => {
    const width = stringWidth(label);
    const region = { x, y, width, hit };
    x += width + 1;
    return region;
  });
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
}) {
  const { lines, flow, ide, annotations, composing, notice } = options;
  const hasAnnotations = annotations > 0 || composing;
  const fixedRows = 3 + Number(!flow) +
    (ide ? 2 + Number(hasAnnotations) + (composing ? 3 : 0) + Number(notice) : 0);
  const available = Math.max(0, lines - fixedRows);
  const canvasReserve = flow ? 0 : 1;
  const noteReserve = composing ? 1 : 0;
  const feedbackHeight = ide ? Math.max(1, Math.min(flow ? 4 : 2, available - canvasReserve - noteReserve)) : 0;
  const annotationCount = ide ? Math.max(0, Math.min(annotations, 3, available - feedbackHeight - canvasReserve - noteReserve)) : 0;
  const remaining = available - feedbackHeight - annotationCount;
  const noteLimit = composing ? Math.max(1, Math.min(4, remaining - canvasReserve)) : 0;
  return { feedbackHeight, annotationCount, hasAnnotations, noteLimit, viewportWithoutNote: flow ? 0 : remaining };
}
