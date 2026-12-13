import { diffArrays } from "diff";
import stringWidth from "string-width";
import { stripVTControlCharacters } from "node:util";
import { markdownBodyLines } from "../markdown/sections.js";

export const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function terminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n?/g, "\n")
    .replace(/\t/g, "    ").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

interface TextRange {
  start: number;
  end: number;
}

export function wrapRanges(text: string, maxWidth: number): TextRange[] {
  const width = Math.max(1, maxWidth);
  if (stringWidth(text) <= width) return [{ start: 0, end: text.length }];

  const ranges: TextRange[] = [];
  let start = 0;
  let length = 0;
  let spaceOffset: number | undefined;
  let spaceWidth = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    const size = stringWidth(segment);
    if (length + size > width && index > start) {
      if (/^\s$/u.test(segment)) {
        ranges.push({ start, end: index });
        start = index + segment.length;
        length = 0;
        spaceOffset = undefined;
        continue;
      }
      if (spaceOffset !== undefined && spaceOffset > start && !/^\s$/u.test(segment)) {
        ranges.push({ start, end: spaceOffset });
        start = spaceOffset;
        length -= spaceWidth;
      }
      if (length + size > width) {
        ranges.push({ start, end: index });
        start = index;
        length = 0;
      }
      spaceOffset = undefined;
    }
    length += size;
    if (/^\s$/u.test(segment)) {
      spaceOffset = index + segment.length;
      spaceWidth = length;
    }
  }
  if (start < text.length || !ranges.length) ranges.push({ start, end: text.length });
  return ranges;
}

export function wrapWords(text: string, width: number): string[] {
  const input = terminalText(text);
  return input.split("\n").flatMap((line) =>
    wrapRanges(line, width).map(({ start, end }) => line.slice(start, end).trimEnd()));
}

type Style = "bold" | "code" | "plain";
interface Span {
  text: string;
  style: Style;
}

export interface MarkdownLine {
  lineNumber: number;
  key: string;
  spans: Span[];
  heading?: number;
  fenced?: boolean;
}

export function parseReaderMarkdown(markdown: string): MarkdownLine[] {
  return [...markdownBodyLines(terminalText(markdown))].map(({ text, fenced, line }) => {
    if (fenced) return { lineNumber: line, key: text, spans: [{ text, style: "code" }], fenced };
    const header = /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(text);
    const content = (header?.[2] ?? text).replace(/^(\s*)[-*+]\s+/, "$1• ");
    const spans: Span[] = [];
    let start = 0;
    for (const match of content.matchAll(/\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`/g)) {
      const index = match.index;
      if (index > start) spans.push({ text: content.slice(start, index), style: "plain" });
      spans.push({ text: match[1] ?? match[2] ?? match[3], style: match[3] ? "code" : "bold" });
      start = index + match[0].length;
    }
    if (start < content.length) spans.push({ text: content.slice(start), style: "plain" });
    return { lineNumber: line, key: text.trim(), spans, heading: header?.[1].length };
  });
}

export interface DiffRow {
  left?: number;
  right?: number;
  changed: boolean;
}

export function classifyDiff(left: readonly string[], right: readonly string[]): DiffRow[] {
  const rows: DiffRow[] = [];
  let leftIndex = 0;
  let rightIndex = 0;
  let removed = 0;
  let added = 0;
  const flush = () => {
    for (let index = 0; index < Math.max(removed, added); index++) {
      rows.push({
        left: index < removed ? leftIndex++ : undefined,
        right: index < added ? rightIndex++ : undefined,
        changed: true,
      });
    }
    removed = 0;
    added = 0;
  };
  const changes = diffArrays([...left], [...right], { timeout: 75 });
  if (!changes) {
    removed = left.length;
    added = right.length;
  }
  for (const change of changes ?? []) {
    if (change.added) added += change.count;
    else if (change.removed) removed += change.count;
    else {
      flush();
      for (let index = 0; index < change.count; index++) {
        rows.push({ left: leftIndex++, right: rightIndex++, changed: false });
      }
    }
  }
  flush();
  return rows;
}

interface WrappedLine {
  lineNumber: number;
  continuation: boolean;
  spans: Span[];
  heading?: number;
  fenced?: boolean;
}

function wrapLine(line: MarkdownLine | undefined, width: number): WrappedLine[] {
  if (!line) return [];
  const text = line.spans.map((span) => span.text).join("");
  return wrapRanges(text, width).map(({ start, end }, index) => {
    const spans = [];
    let offset = 0;
    for (const span of line.spans) {
      const from = Math.max(0, start - offset);
      const to = Math.min(span.text.length, end - offset);
      if (from < to) spans.push({ ...span, text: span.text.slice(from, to) });
      offset += span.text.length;
    }
    return { spans, lineNumber: line.lineNumber, continuation: index > 0, heading: index === 0 ? line.heading : undefined, fenced: line.fenced };
  });
}

export interface ReaderRow {
  left?: WrappedLine;
  right?: WrappedLine;
  changed: boolean;
}

export function layoutReader(
  left: MarkdownLine[],
  right: MarkdownLine[],
  diff: DiffRow[],
  leftWidth: number,
  rightWidth: number,
  sideBySide: boolean,
) {
  const rows: ReaderRow[] = [];
  const leftSections: number[] = [];
  const rightSections: number[] = [];
  for (const row of diff) {
    if (!sideBySide && row.left === undefined) continue;
    const a = row.left === undefined ? undefined : left[row.left];
    const b = row.right === undefined ? undefined : right[row.right];
    if (a?.heading === 2) leftSections.push(rows.length);
    if (sideBySide && b?.heading === 2) rightSections.push(rows.length);
    const leftLines = wrapLine(a, leftWidth);
    const rightLines = sideBySide ? wrapLine(b, rightWidth) : [];
    for (let index = 0; index < Math.max(leftLines.length, rightLines.length); index++) {
      rows.push({ left: leftLines[index], right: rightLines[index], changed: row.changed });
    }
  }
  return { rows, leftSections, rightSections };
}

export function jumpSection(sections: readonly number[], offset: number, direction: -1 | 1): number {
  if (direction === 1) return sections.find((section) => section > offset) ?? offset;
  return sections.findLast((section) => section < offset) ?? 0;
}

export function renderFlowDraft(
  lines: MarkdownLine[],
  width: number,
  color: boolean,
  comparison?: MarkdownLine[],
  showLines = false,
): string {
  const changed = comparison ? new Set(classifyDiff(
    lines.map(({ key }) => key), comparison.map(({ key }) => key),
  ).filter((row) => row.changed).map((row) => row.left)) : undefined;
  const digits = String(lines.at(-1)?.lineNumber ?? 1).length;
  const bodyWidth = showLines ? Math.max(1, width - digits - 1) : width;
  return lines.flatMap((line, index) => wrapLine(line, bodyWidth).map(({ spans, heading, continuation }) => {
    const gutter = showLines ? `${(continuation ? "" : String(line.lineNumber)).padStart(digits)} ` : "";
    if (!color) return gutter + spans.map(({ text }) => text).join("");
    const tint = changed ? (changed.has(index) ? 33 : 2) : heading ? 36 : undefined;
    return gutter + spans.map(({ text, style }) => {
      const attributes = [tint ?? (style === "code" ? 36 : undefined), heading || style === "bold" ? 1 : undefined]
        .filter((attribute) => attribute !== undefined);
      return attributes.length ? `\x1b[${attributes.join(";")}m${text}\x1b[0m` : text;
    }).join("");
  })).join("\n");
}
