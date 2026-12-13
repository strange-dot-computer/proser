import stringWidth from "string-width";
import type { HumanReviewAnnotation, HumanReviewVerdict } from "../types.js";
import type { CompareViewMode } from "./copy.js";
import type { ReaderRow } from "./reader.js";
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
