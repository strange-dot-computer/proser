import { randomUUID } from "node:crypto";
import { Box, Text, render, useApp, useInput, useStdout } from "ink";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { HumanReviewAnnotation, HumanReviewVerdict } from "../types.js";
import { reviewExcerpt } from "../workspace/human-review.js";
import { COMPARE_HEADER_COPY, COMPARE_REVEAL_COPY, COMPARE_REVIEW_COPY as COPY } from "./copy.js";
import {
  classifyDiff, graphemes, layoutReader, parseReaderMarkdown, renderFlowDraft, terminalText, wrapRanges,
  type ReaderRow,
} from "./reader.js";
import { controlRegions, hitTest, lineRange, paneLineRegions, type HitRegion, type ReviewHit } from "./review-layout.js";
import type { ReaderMode } from "./reader-mode.js";
import {
  cycleReviewFocus, deleteAnnotation, escapeReview, initialReview, parseMouse, readerMode, readerPair, readerView,
  saveAnnotation, startAnnotation, updateReader, updateTextInput, verdicts, type ReaderState, type TextInput,
} from "./state.js";

export interface Reveal {
  rows: string[];
  agreement: string;
  confirmation: string;
  followUp?: string;
}

export interface ReviewSubmission {
  winner: HumanReviewVerdict;
  feedback: string;
  annotations: HumanReviewAnnotation[];
}

export interface ComparisonProps {
  options: [{ label: string; markdown: string }, { label: string; markdown: string }];
  target: string;
  initialMode?: ReaderMode;
  savedReveal?: Reveal;
  onSubmit(input: ReviewSubmission): Promise<Reveal>;
}

type Result = "next" | "quit" | "follow-up";

function useDimensions() {
  const { stdout } = useStdout();
  const dimensions = () => ({ columns: stdout.columns || 80, lines: stdout.rows || 24 });
  const [size, setSize] = useState(dimensions);
  useEffect(() => {
    const resize = () => setSize(dimensions());
    stdout.on("resize", resize);
    return () => { stdout.off("resize", resize); };
  }, [stdout]);
  return size;
}

function DraftLine({ line, selected, lens, changed, gutter }: {
  line: ReaderRow["left"];
  selected: boolean;
  lens: boolean;
  changed: boolean;
  gutter: number;
}) {
  if (!line) return <Text> </Text>;
  return (
    <Text wrap="truncate-end" inverse={selected} dimColor={!selected && lens && !changed}
      bold={line.heading !== undefined} color={lens && changed ? "yellow" : line.heading ? "cyan" : undefined}>
      <Text dimColor>{(line.continuation ? "" : String(line.lineNumber)).padStart(gutter - 1)} </Text>
      {line.spans.map(({ text, style }, index) => (
        <Text key={index} bold={style === "bold" || undefined} color={style === "code" && !lens ? "cyan" : undefined}>{text}</Text>
      ))}
    </Text>
  );
}

function inputRows(input: TextInput, width: number, height: number, focused: boolean): ReactNode[] {
  let offset = 0;
  const rows = input.feedback.split("\n").flatMap((line) => {
    const startOffset = offset;
    offset += line.length + 1;
    return wrapRanges(line, Math.max(1, width - 3)).map(({ start, end }) => ({
      text: line.slice(start, end), start: startOffset + start,
    }));
  });
  const cursorRow = Math.max(0, rows.findLastIndex((row) => row.start <= input.cursor));
  const first = focused ? Math.max(0, cursorRow - height + 1) : 0;
  return Array.from({ length: height }, (_, index) => {
    const row = rows[first + index];
    const position = Math.min(row?.text.length ?? 0, input.cursor - (row?.start ?? 0));
    const cursor = focused && first + index === cursorRow
      ? graphemes.segment(row.text.slice(position))[Symbol.iterator]().next().value?.segment ?? " "
      : undefined;
    return <Text wrap="truncate-end"><Text color={focused ? "cyan" : "gray"}>│ </Text>
      {cursor ? <>{row.text.slice(0, position)}<Text inverse>{cursor}</Text>{row.text.slice(position + cursor.length)}</> : row?.text || " "}
    </Text>;
  });
}

function Comparison({ options, target, initialMode, savedReveal, onSubmit }: ComparisonProps) {
  const { exit } = useApp();
  const { stdout, write } = useStdout();
  const { columns, lines } = useDimensions();
  const [reader, setReader] = useState<ReaderState>({ active: 0, offset: 0, lens: false, modeOverride: initialMode });
  const [review, setReview] = useState(() => initialReview(columns, initialMode));
  const [reveal, setReveal] = useState(savedReveal);
  const [error, setError] = useState<string>();
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const pasting = useRef(false);
  const press = useRef<ReviewHit | undefined>(undefined);

  const flow = readerMode(reader, columns) === "flow";
  const flowReading = flow && !review.ide && !reveal;
  const trackMouse = !flow && !reveal;
  useEffect(() => {
    stdout.write("\x1b[?2004h");
    return () => { stdout.write("\x1b[?2004l"); };
  }, [stdout]);
  useEffect(() => {
    if (!trackMouse) return;
    stdout.write("\x1b[?1000h\x1b[?1006h");
    return () => {
      press.current = undefined;
      stdout.write("\x1b[?1000l\x1b[?1006l");
    };
  }, [stdout, trackMouse]);

  const markdown = useMemo(() => options.map(({ markdown }) => parseReaderMarkdown(markdown)), [options]);
  const flowOutput = useMemo(() => {
    if (!flowReading) return null;
    const color = stdout.hasColors?.() ?? true;
    const indexes = reader.stacked ? [0, 1] : [reader.active];
    return indexes.map((index) => {
      const label = terminalText(options[index].label);
      const banner = color ? `\x1b[1;36m${label}\x1b[0m` : label;
      return `${banner}\n\n${renderFlowDraft(markdown[index], columns, color, reader.lens ? markdown[1 - index] : undefined)}`;
    }).join("\n\n");
  }, [flowReading, stdout, reader.stacked, reader.active, reader.lens, options, markdown, columns]);
  useEffect(() => {
    if (flowOutput !== null) write(`\x1b[2J\x1b[3J\x1b[H${flowOutput}\n\n`);
  }, [flowOutput, reader.lens, write]);

  const side = readerView(reader, columns) === "side-by-side";
  const stacked = Boolean(reader.stacked && !side);
  const [leftIndex, rightIndex] = readerPair(reader.active, 2, side || stacked);
  const leftWidth = side ? Math.max(1, Math.floor((columns - 3) / 2)) : columns;
  const rightWidth = Math.max(1, columns - leftWidth - 3);
  const gutter = String(Math.max(...markdown.map((draft) => draft.at(-1)?.lineNumber ?? 1))).length + 1;
  const diff = useMemo(() => flow || reveal ? [] : classifyDiff(
    markdown[leftIndex].map(({ key }) => key), markdown[rightIndex].map(({ key }) => key),
  ), [flow, reveal, markdown, leftIndex, rightIndex]);
  const layout = useMemo(() => layoutReader(
    markdown[leftIndex], markdown[rightIndex], diff, leftWidth - gutter, rightWidth - gutter, side,
  ), [markdown, leftIndex, rightIndex, diff, leftWidth, rightWidth, gutter, side]);
  const stackedLayout = useMemo(() => stacked && !flow && !reveal ? layoutReader(
    markdown[rightIndex], markdown[leftIndex],
    classifyDiff(markdown[rightIndex].map(({ key }) => key), markdown[leftIndex].map(({ key }) => key)),
    leftWidth - gutter, 1, false,
  ) : undefined, [stacked, flow, reveal, markdown, rightIndex, leftIndex, leftWidth, gutter]);
  const allRows = stackedLayout ? [...layout.rows, { changed: false }, ...stackedLayout.rows] : layout.rows;
  const feedbackHeight = flow ? 4 : 2;
  const composerHeight = review.composer ? 4 : 0;
  const annotationCount = Math.min(review.annotations.length, 3);
  const hasAnnotations = annotationCount > 0 || review.composer !== undefined;
  const dockHeight = review.ide ? feedbackHeight + 2 + composerHeight + annotationCount + Number(hasAnnotations) + Number(Boolean(error || busy)) : 0;
  const viewport = Math.max(1, lines - dockHeight - 4);
  const maxOffset = Math.max(0, allRows.length - viewport);
  const offset = Math.min(reader.offset, maxOffset);
  const mainSections = reader.active === leftIndex ? layout.leftSections : layout.rightSections;
  const regions: HitRegion[] = [];
  const screen: ReactNode[] = [];
  const controls = (items: Array<{ label: string; hit: ReviewHit; active?: boolean }>) => {
    regions.push(...controlRegions(screen.length + 1, items));
    screen.push(<Text wrap="truncate-end">{items.map(({ label, active }, index) =>
      <Text key={label} color={active ? "cyan" : undefined} bold={active}>{index ? " " : ""}{label}</Text>)}</Text>);
  };

  const submit = () => {
    if (saving.current || review.composer) return;
    if (!review.verdict) {
      setError(COPY.verdictRequired);
      setReview((state) => ({ ...state, focus: "verdict" }));
      return;
    }
    saving.current = true;
    setBusy(true);
    setError(undefined);
    void onSubmit({ winner: review.verdict, feedback: review.feedback.feedback, annotations: review.annotations })
      .then(setReveal, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => { saving.current = false; setBusy(false); });
  };

  const activate = (hit: ReviewHit) => {
    switch (hit.kind) {
      case "view":
        if (hit.view === "flow") {
          setReader((state) => ({ ...state, modeOverride: "flow" }));
          setReview((state) => ({ ...state, ide: false }));
        } else if (hit.view !== "viewport") {
          setReader((state) => ({ ...state, modeOverride: "viewport", viewOverride: hit.view as "single" | "side-by-side", stacked: false }));
        }
        break;
      case "diff": setReader((state) => ({ ...state, lens: !state.lens })); break;
      case "save": submit(); break;
      case "verdict": setReview((state) => ({ ...state, focus: "verdict", verdict: hit.verdict })); setError(undefined); break;
      case "feedback": setReview((state) => state.composer ? state : { ...state, focus: "feedback" }); break;
      case "edit": setReview((state) => startAnnotation({ ...state, selected: hit.index }, state.annotations[hit.index])); break;
      case "delete": setReview((state) => deleteAnnotation(state, hit.index)); break;
      case "saveAnnotation": setReview(saveAnnotation); break;
      case "cancelAnnotation": setReview(escapeReview); break;
      case "line": case "note": break;
    }
  };

  useInput((input, key) => {
    if (input === "[200~") { pasting.current = true; return; }
    if (input === "[201~") { pasting.current = false; return; }
    if (saving.current || key.eventType === "release") return;
    const mouse = parseMouse(input);
    if (mouse) {
      if (trackMouse && mouse.wheel) setReader((state) => ({
        ...state, offset: Math.max(0, Math.min(maxOffset, Math.min(state.offset, maxOffset) + mouse.wheel)),
      }));
      if (!review.ide || !trackMouse || mouse.kind === "other") return;
      const hit = hitTest(regions, mouse.x, mouse.y);
      if (mouse.kind === "press") { press.current = hit; return; }
      const start = press.current;
      press.current = undefined;
      const range = lineRange(start, hit);
      if (range) {
        const quote = reviewExcerpt(options[range.option === "A" ? 0 : 1].markdown, range.startLine, range.endLine);
        setReview((state) => startAnnotation(state, { ...range, id: randomUUID(), quote, note: "" }));
      } else if (hit && start && JSON.stringify(start) === JSON.stringify(hit)) activate(hit);
      return;
    }
    if (!pasting.current && key.ctrl && input === "c") { exit("quit"); return; }
    if (reveal) {
      if (pasting.current) return;
      if (input === "n" && reveal.followUp) exit("follow-up");
      else if (input === "q" || key.return) exit(input === "q" ? "quit" : "next");
      return;
    }
    if (pasting.current) {
      if (review.ide) setReview((state) => state.composer
        ? { ...state, composer: { ...state.composer, input: updateTextInput(state.composer.input, input, key, true) } }
        : { ...state, focus: "feedback", feedback: updateTextInput(state.feedback, input, key, true) });
      return;
    }
    if (key.escape) { setReview(escapeReview); return; }
    if (!review.ide) {
      const shortcut = input.toLowerCase();
      if (shortcut === "q") { exit("quit"); return; }
      if (key.return || shortcut === "i") {
        setReview((state) => ({ ...state, ide: true, focus: key.return ? "verdict" : "feedback" }));
        return;
      }
      setReader((state) => updateReader(state, input === "G" ? input : shortcut, key, {
        columns, optionCount: 2, viewport, maxOffset, sections: mainSections,
      }));
      return;
    }
    if (review.composer) {
      if (key.return) setReview(saveAnnotation);
      else setReview((state) => state.composer
        ? { ...state, composer: { ...state.composer, input: updateTextInput(state.composer.input, input, key) } } : state);
      return;
    }
    if ((key.ctrl && key.return) || /^\[13;5(?:u|~)$/.test(input)) { submit(); return; }
    if (key.tab) { setReview((state) => cycleReviewFocus(state, key.shift)); return; }
    if (review.focus === "feedback") {
      setReview((state) => ({ ...state, feedback: updateTextInput(state.feedback, input, key) }));
    } else if (review.focus === "annotations") {
      if (key.return || input === "e") {
        const annotation = review.annotations[review.selected];
        if (annotation) setReview((state) => startAnnotation(state, annotation));
      } else if (key.backspace || key.delete || input === "d") {
        setReview((state) => deleteAnnotation(state, state.selected));
      } else if (key.upArrow || key.downArrow) {
        setReview((state) => ({ ...state, selected: Math.max(0, Math.min(state.annotations.length - 1, state.selected + (key.upArrow ? -1 : 1))) }));
      }
    } else if (review.focus === "save" && key.return) {
      submit();
    } else if (review.focus === "verdict") {
      const selected = verdicts.indexOf(review.verdict ?? "tie");
      const typed = input.toLowerCase();
      const verdict = typed === "a" ? "A" : typed === "b" ? "B" : typed === "t" ? "tie"
        : key.leftArrow || key.rightArrow ? verdicts[(selected + (key.leftArrow ? 2 : 1)) % 3]
        : key.return && !review.verdict ? "tie" : undefined;
      if (verdict) {
        setReview((state) => ({ ...state, verdict }));
        setError(undefined);
      }
    }
  });

  if (reveal) {
    screen.push(<Text bold color="cyan">{COMPARE_REVEAL_COPY.title}</Text>);
    for (const row of reveal.rows) screen.push(<Text wrap="truncate-end">{terminalText(row)}</Text>);
    screen.push(<Text bold>{terminalText(reveal.agreement)}</Text>, <Text>{terminalText(reveal.confirmation)}</Text>);
    if (reveal.followUp) screen.push(<Text color="cyan" wrap="truncate-end">[n] {reveal.followUp}</Text>);
    screen.push(<Text dimColor>{COMPARE_REVEAL_COPY.exitHint}</Text>);
  } else if (flowReading) {
    screen.push(<Text bold wrap="truncate-end">{reader.stacked ? COPY.stacked : options[reader.active].label} · {COPY.flow} · {COMPARE_HEADER_COPY.diffLens[reader.lens ? "on" : "off"]}</Text>);
    screen.push(<Text dimColor wrap="truncate-end">{columns < 60 ? COPY.compactFlowHints : COPY.flowHints}</Text>);
  } else {
    screen.push(<Text bold wrap="truncate-end">{terminalText(target)} · {COMPARE_HEADER_COPY.blindBadge}</Text>);
    controls([
      { label: `[${COMPARE_HEADER_COPY.viewMode["side-by-side"]}]`, hit: { kind: "view", view: "side-by-side" }, active: !flow && side },
      { label: `[${COMPARE_HEADER_COPY.viewMode.single}]`, hit: { kind: "view", view: "single" }, active: !flow && !side },
      { label: `[${COPY.flow}]`, hit: { kind: "view", view: "flow" }, active: flow },
      { label: `[${COMPARE_HEADER_COPY.diffLens[reader.lens ? "on" : "off"]}]`, hit: { kind: "diff" }, active: reader.lens },
    ]);
    if (!flow) {
      screen.push(<Box>
        <Box width={leftWidth}><Text bold color="cyan">{options[leftIndex].label}</Text></Box>
        {side && <><Text> │ </Text><Text bold color="cyan">{options[rightIndex].label}</Text></>}
      </Box>);
      const selected = review.composer?.annotation;
      const selectedLine = (option: "A" | "B", line?: number) =>
        selected?.option === option && line !== undefined && line >= selected.startLine && line <= selected.endLine;
      for (let index = 0; index < viewport; index++) {
        const current = offset + index;
        const row = allRows[current];
        if (stacked && current === layout.rows.length) {
          screen.push(<Text color="cyan" bold>{options[rightIndex].label}</Text>);
          continue;
        }
        const left: "A" | "B" = (stacked && current > layout.rows.length ? rightIndex : leftIndex) === 0 ? "A" : "B";
        const right = rightIndex === 0 ? "A" : "B";
        if (row) regions.push(...paneLineRegions([row], screen.length + 1, { left, right: side ? right : undefined, leftWidth, rightWidth }));
        screen.push(<Box>
          <Box width={leftWidth}><DraftLine line={row?.left} selected={selectedLine(left, row?.left?.lineNumber)} lens={reader.lens} changed={row?.changed ?? false} gutter={gutter} /></Box>
          {side && <><Text dimColor> │ </Text><Box width={rightWidth}><DraftLine line={row?.right} selected={selectedLine(right, row?.right?.lineNumber)} lens={reader.lens} changed={row?.changed ?? false} gutter={gutter} /></Box></>}
        </Box>);
      }
    }
    if (review.ide) {
      screen.push(<Text bold color={review.focus === "feedback" ? "cyan" : undefined}>{COPY.feedback}</Text>);
      regions.push({ x: 1, y: screen.length, width: columns, height: feedbackHeight + 1, hit: { kind: "feedback" } });
      screen.push(...inputRows(review.feedback, columns, feedbackHeight, !review.composer && review.focus === "feedback"));
      if (hasAnnotations) screen.push(<Text bold color={review.focus === "annotations" ? "cyan" : undefined}>{COPY.annotations}</Text>);
      if (review.composer) {
        const { annotation, input } = review.composer;
        screen.push(<Text wrap="truncate-end" bold>{annotation.option} L{annotation.startLine}–{annotation.endLine}</Text>);
        screen.push(<Text wrap="truncate-end" dimColor>{terminalText(annotation.quote).replace(/\n/g, " ")}</Text>);
        screen.push(...inputRows(input, columns, 1, true));
        controls([{ label: `[${COPY.saveNote}]`, hit: { kind: "saveAnnotation" } }, { label: `[${COPY.cancel}]`, hit: { kind: "cancelAnnotation" } }]);
      }
      const start = Math.min(Math.max(0, review.selected - 1), review.annotations.length - annotationCount);
      for (let index = start; index < start + annotationCount; index++) {
        const annotation = review.annotations[index];
        const flatten = (value: string) => terminalText(value).replace(/\n/g, " ");
        regions.push(
          { x: 1, y: screen.length + 1, width: columns - 4, hit: { kind: "edit", index } },
          { x: columns - 2, y: screen.length + 1, width: 3, hit: { kind: "delete", index } },
        );
        screen.push(<Box>
          <Box width={columns - 4}><Text wrap="truncate-end" color={index === review.selected && review.focus === "annotations" ? "cyan" : undefined}>
            {index === review.selected ? "›" : " "} [{annotation.option} L{annotation.startLine}–{annotation.endLine}] "{flatten(annotation.quote)}" · {flatten(annotation.note)}
          </Text></Box>
          <Text> {COPY.delete}</Text>
        </Box>);
      }
      controls([
        ...verdicts.map((verdict) => ({
          label: `[${verdict === "tie" ? COPY.tie : verdict}]`, hit: { kind: "verdict" as const, verdict },
          active: review.verdict === verdict || (!review.verdict && review.focus === "verdict"),
        })),
        { label: `[${COPY.save}]`, hit: { kind: "save" }, active: review.focus === "save" },
      ]);
      if (error || busy) screen.push(<Text color="yellow" wrap="truncate-end">{busy ? COPY.saving : error}</Text>);
    }
    screen.push(<Text dimColor wrap="truncate-end">{review.ide ? COPY.ideHints : COPY.shortcutHints}</Text>);
  }

  return <Box flexDirection="column" height={flowReading ? 2 : undefined} overflow="hidden">
    {screen.map((node, index) => <Box key={index} height={1} flexShrink={0}>{node}</Box>)}
  </Box>;
}

export async function runComparison(props: ComparisonProps): Promise<Result> {
  const app = render(<Comparison {...props} />, {
    incrementalRendering: true,
    exitOnCtrlC: false,
    kittyKeyboard: { mode: "auto", flags: ["disambiguateEscapeCodes"] },
  });
  try {
    const result = await app.waitUntilExit();
    return result === "next" || result === "follow-up" ? result : "quit";
  } finally {
    app.cleanup();
  }
}
