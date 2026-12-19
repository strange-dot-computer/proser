import { randomUUID } from "node:crypto";
import { Box, Text, render, useApp, useInput, useStdout } from "ink";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { HumanReviewAnnotation, HumanReviewVerdict } from "../types.js";
import { reviewExcerpt } from "../workspace/human-review.js";
import { COMPARE_HEADER_COPY, COMPARE_REVEAL_COPY, COMPARE_REVIEW_COPY as COPY, formatAnnotationPassage, formatVerdictRadio } from "./copy.js";
import {
  classifyDiff, graphemes, layoutReader, parseReaderMarkdown, renderFlowDraft, terminalText,
  type ReaderRow,
} from "./reader.js";
import { controlRegions, hitTest, layoutFormActions, layoutTextInput, lineRange, paneLineRegions, reviewDockLayout, type HitRegion, type ReviewHit } from "./review-layout.js";
import type { ReaderMode } from "./reader-mode.js";
import {
  cycleReviewFocus, deleteAnnotation, escapeReview, initialReview, moveReviewVertically, parseMouse, readerMode, readerPair, readerView,
  isSubmitShortcut, saveAnnotation, startAnnotation, updateAnnotationInput, updateReader, updateTextInput, verdicts, type ReaderState, type TextInput,
} from "./state.js";

export interface Reveal {
  rounds: { title?: string; rows: string[]; agreement: string }[];
  confirmation: string;
}

export interface ReviewSubmission {
  winner: HumanReviewVerdict;
  feedback: string;
  annotations: HumanReviewAnnotation[];
}

const emptyDrafts = [{ label: "", markdown: "" }, { label: "", markdown: "" }] as const;

export interface ComparisonRound {
  options: readonly [{ label: string; markdown: string }, { label: string; markdown: string }];
  indicator?: string;
  scoped?: boolean;
  onSubmit(input: ReviewSubmission): Promise<ComparisonScreen>;
  onSkip(): Promise<Reveal | void> | Reveal | void;
}

export type ComparisonScreen = ComparisonRound | Reveal;

export interface ComparisonProps {
  screen: ComparisonScreen;
  target: string;
  initialMode?: ReaderMode;
  scoped?: boolean;
}

type Result = "next" | "quit";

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

function inputRows(input: TextInput, layout: ReturnType<typeof layoutTextInput>, focused: boolean): ReactNode[] {
  const { rows, cursorRow, first, height } = layout;
  return Array.from({ length: height }, (_, index) => {
    const row = rows[index];
    const position = Math.min(row?.text.length ?? 0, input.cursor - (row?.start ?? 0));
    const cursor = focused && first + index === cursorRow
      ? graphemes.segment(row.text.slice(position))[Symbol.iterator]().next().value?.segment ?? " "
      : undefined;
    return <Text wrap="truncate-end"><Text color={focused ? "cyan" : "gray"}>│ </Text>
      {cursor ? <>{row.text.slice(0, position)}<Text inverse>{cursor}</Text>{row.text.slice(position + cursor.length)}</> : row?.text || " "}
    </Text>;
  });
}

function Comparison({ screen: initialScreen, target, initialMode, scoped }: ComparisonProps) {
  const { exit } = useApp();
  const { stdout, write } = useStdout();
  const { columns, lines } = useDimensions();
  const [reader, setReader] = useState<ReaderState>({ active: 0, offset: 0, lens: false, modeOverride: initialMode });
  const [review, setReview] = useState(() => initialReview(columns, initialMode));
  const [stage, setStage] = useState(initialScreen);
  const reveal = "rounds" in stage ? stage : undefined;
  const round = "options" in stage ? stage : undefined;
  const options = round?.options ?? emptyDrafts;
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
  useEffect(() => {
    if (!round || !(round.scoped ?? scoped)) return;
    const first = layout.rows.findIndex((row) => row.changed);
    if (first >= 0) setReader((state) => ({ ...state, offset: Math.max(0, first - 2) }));
  }, [round]);
  const allRows = stackedLayout ? [...layout.rows, { changed: false }, ...stackedLayout.rows] : layout.rows;
  const composerActions = layoutFormActions(1, columns, [], [
    { label: COPY.cancel, hit: { kind: "cancelAnnotation" } },
    { label: COPY.saveNote, hit: { kind: "saveAnnotation" } },
  ]);
  const verdictActions = layoutFormActions(1, columns, verdicts.map((verdict) => ({
    label: formatVerdictRadio(verdict, review.verdict === verdict), hit: { kind: "verdict", verdict },
    active: review.verdict === verdict || (!review.verdict && review.focus === "verdict"),
  })), [
    { label: COPY.skip, hit: { kind: "skip" }, active: review.focus === "skip" },
    { label: COPY.submit, hit: { kind: "save" }, active: review.focus === "save" },
  ], 2);
  const { dock, showViewControls, showCanvas, feedbackHeight, annotationCount, hasAnnotations, noteLimit, viewportWithoutNote } = reviewDockLayout({
    lines, flow, ide: review.ide, annotations: review.annotations.length,
    composing: Boolean(review.composer), notice: Boolean(error || busy),
    extraActionRows: review.composer ? composerActions.length - 1 : review.ide ? verdictActions.length - 1 : 0,
  });
  const noteLayout = review.composer ? layoutTextInput(review.composer.input, columns, noteLimit, true) : undefined;
  const viewport = Math.max(0, viewportWithoutNote - (noteLayout?.height ?? 0));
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

  const formActions = (rows: ReturnType<typeof layoutFormActions>) => {
    const top = screen.length;
    for (const row of rows) {
      regions.push(...row.map((region) => ({ ...region, y: top + region.y })));
      screen.push(<Text wrap="truncate-end">{row.map(({ label, active, x }, index) => {
        const previous = row[index - 1];
        const gap = x - (previous ? previous.x + previous.width : 1);
        return <Text key={label} color={active ? "cyan" : undefined} bold={active}>{" ".repeat(gap)}{label}</Text>;
      })}</Text>);
    }
  };

  const finishReview = async (action: () => ComparisonScreen | void | Promise<ComparisonScreen | void>) => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const next = await action();
      if (!next) {
        exit("next");
        return;
      }
      if ("options" in next) {
        setReview(initialReview(columns, reader.modeOverride));
        setReader((state) => ({ ...state, active: 0, offset: 0 }));
        press.current = undefined;
      }
      setStage(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  const submit = () => {
    if (!round || saving.current) return;
    const effective = review.composer ? (review.composer.input.feedback.trim() ? saveAnnotation(review) : { ...review, composer: undefined }) : review;
    if (review.composer) setReview(effective);
    const { verdict, feedback, annotations } = effective;
    if (!verdict && !feedback.feedback.trim() && !annotations.length) {
      setError(COPY.verdictRequired);
      setReview((state) => ({ ...state, focus: "verdict" }));
      return;
    }
    void finishReview(() => round.onSubmit({ winner: (verdict ?? "none") === "none" && round.scoped === undefined ? "tie" : verdict ?? "none", feedback: feedback.feedback, annotations }));
  };

  const skip = () => {
    if (round) void finishReview(round.onSkip);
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
      case "skip": skip(); break;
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
      if (input === "q" || key.return) exit(input === "q" ? "quit" : "next");
      return;
    }
    if (pasting.current) {
      if (review.ide) setReview((state) => state.composer
        ? { ...state, composer: { ...state.composer, input: updateTextInput(state.composer.input, input, key, true) } }
        : { ...state, focus: "feedback", feedback: updateTextInput(state.feedback, input, key, true) });
      return;
    }
    if (key.escape && (!input || input === "\x1b")) { setReview(escapeReview); return; }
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
    if (isSubmitShortcut(input, key, Boolean(review.composer))) { submit(); return; }
    if (review.composer) {
      setReview((state) => updateAnnotationInput(state, input, key));
      return;
    }
    if (key.tab) { setReview((state) => cycleReviewFocus(state, key.shift)); return; }
    if ((key.upArrow || key.downArrow) && !(review.focus === "feedback" && key.super)) {
      setReview((state) => moveReviewVertically(state, key.upArrow ? -1 : 1, columns));
      return;
    }
    if (review.focus === "feedback") {
      setReview((state) => ({ ...state, feedback: updateTextInput(state.feedback, input, key) }));
    } else if (review.focus === "annotations") {
      if (key.return || input === "e") {
        const annotation = review.annotations[review.selected];
        if (annotation) setReview((state) => startAnnotation(state, annotation));
      } else if (key.backspace || key.delete || input === "d") {
        setReview((state) => deleteAnnotation(state, state.selected));
      }
    } else if (review.focus === "skip" && (key.return || input === " ")) {
      skip();
    } else if (review.focus === "save" && key.return) {
      submit();
    } else if (review.focus === "verdict") {
      const selected = verdicts.indexOf(review.verdict === "tie" ? "none" : review.verdict ?? "none");
      const typed = input.toLowerCase();
      const verdict = typed === "a" ? "A" : typed === "b" ? "B" : (typed === "t" || typed === "n") ? "none"
        : key.leftArrow || key.rightArrow ? verdicts[(selected + (key.leftArrow ? 2 : 1)) % 3]
        : key.return && !review.verdict ? "none" : undefined;
      if (verdict) {
        setReview((state) => ({ ...state, verdict }));
        setError(undefined);
      }
    }
  });

  if (reveal) {
    screen.push(<Text bold color="cyan">{COMPARE_REVEAL_COPY.title}</Text>);
    for (const { title, rows, agreement } of reveal.rounds) {
      if (title) screen.push(<Text bold color="cyan">{title}</Text>);
      for (const row of rows) screen.push(<Text wrap="truncate-end">{terminalText(row)}</Text>);
      screen.push(<Text bold wrap="truncate-end">{terminalText(agreement)}</Text>);
    }
    screen.push(<Text wrap="truncate-end">{terminalText(reveal.confirmation)}</Text>);
    screen.push(<Text dimColor>{COMPARE_REVEAL_COPY.exitHint}</Text>);
  } else if (flowReading) {
    screen.push(<Text bold wrap="truncate-end">{round?.indicator && `${round.indicator} · `}{reader.stacked ? COPY.stacked : options[reader.active].label} · {COPY.flow} · {COMPARE_HEADER_COPY.diffLens[reader.lens ? "on" : "off"]}</Text>);
    screen.push(<Text dimColor wrap="truncate-end">{columns < 60 ? COPY.compactFlowHints : COPY.flowHints}</Text>);
  } else {
    screen.push(<Text bold wrap="truncate-end">{round?.indicator && `${round.indicator} · `}{terminalText(target)} · {COMPARE_HEADER_COPY.blindBadge}</Text>);
    if (showViewControls) controls([
      { label: `[${COMPARE_HEADER_COPY.viewMode["side-by-side"]}]`, hit: { kind: "view", view: "side-by-side" }, active: !flow && side },
      { label: `[${COMPARE_HEADER_COPY.viewMode.single}]`, hit: { kind: "view", view: "single" }, active: !flow && !side },
      { label: `[${COPY.flow}]`, hit: { kind: "view", view: "flow" }, active: flow },
      { label: `[${COMPARE_HEADER_COPY.diffLens[reader.lens ? "on" : "off"]}]`, hit: { kind: "diff" }, active: reader.lens },
    ]);
    if (showCanvas) {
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
        if (row && dock !== "composer") regions.push(...paneLineRegions([row], screen.length + 1, { left, right: side ? right : undefined, leftWidth, rightWidth }));
        screen.push(<Box>
          <Box width={leftWidth}><DraftLine line={row?.left} selected={selectedLine(left, row?.left?.lineNumber)} lens={reader.lens} changed={row?.changed ?? false} gutter={gutter} /></Box>
          {side && <><Text dimColor> │ </Text><Box width={rightWidth}><DraftLine line={row?.right} selected={selectedLine(right, row?.right?.lineNumber)} lens={reader.lens} changed={row?.changed ?? false} gutter={gutter} /></Box></>}
        </Box>);
      }
    }
    if (review.composer && noteLayout) {
      const { annotation, input } = review.composer;
      const quote = terminalText(annotation.quote).replace(/\n/g, " ");
      screen.push(<Text wrap="truncate-end" bold>{formatAnnotationPassage(annotation.option, annotation.startLine, annotation.endLine, quote)}</Text>);
      screen.push(...inputRows(input, noteLayout, true));
      formActions(composerActions);
    } else if (dock === "review") {
      const feedbackFocused = review.focus === "feedback";
      screen.push(<Text bold color={feedbackFocused ? "cyan" : undefined}>{COPY.feedback}</Text>);
      regions.push({ x: 1, y: screen.length, width: columns, height: feedbackHeight + 1, hit: { kind: "feedback" } });
      screen.push(...inputRows(review.feedback, layoutTextInput(review.feedback, columns, feedbackHeight, false, feedbackFocused), feedbackFocused));
      if (hasAnnotations) screen.push(<Text bold color={review.focus === "annotations" ? "cyan" : undefined}>{COPY.annotations}</Text>);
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
      formActions(verdictActions);
      if (error || busy) screen.push(<Text color="yellow" wrap="truncate-end">{busy ? COPY.submitting : error}</Text>);
    }
    screen.push(<Text dimColor wrap="truncate-end">{dock === "composer" ? COPY.composerHints : review.ide ? COPY.ideHints : COPY.shortcutHints}</Text>);
  }

  return <Box flexDirection="column" height={flowReading ? 2 : Math.min(lines, screen.length)} overflow="hidden">
    {screen.map((node, index) => <Box key={index} height={1} flexShrink={0}>{node}</Box>)}
  </Box>;
}

type LegacyComparisonProps = Omit<ComparisonProps, "screen"> & {
  screen: Reveal | (Omit<ComparisonRound, "onSubmit"> & {
    onSubmit(input: Omit<ReviewSubmission, "winner"> & { winner: Exclude<HumanReviewVerdict, "none"> }): Promise<ComparisonScreen>;
  });
};

export function runComparison(props: LegacyComparisonProps): Promise<Result>;
export function runComparison(props: ComparisonProps): Promise<Result>;
export async function runComparison(props: ComparisonProps | LegacyComparisonProps): Promise<Result> {
  const app = render(<Comparison {...props as ComparisonProps} />, {
    incrementalRendering: true,
    exitOnCtrlC: false,
    kittyKeyboard: { mode: "auto", flags: ["disambiguateEscapeCodes"] },
  });
  try {
    const result = await app.waitUntilExit();
    return result === "next" ? result : "quit";
  } finally {
    app.cleanup();
  }
}
