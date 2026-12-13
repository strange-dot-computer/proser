import { Box, Text, render, useApp, useInput, useStdout } from "ink";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  buildDecisionChoices, COMPARE_DECISION_COPY, COMPARE_DRAWER_KEYBINDINGS,
  COMPARE_FLOW_COPY, COMPARE_HEADER_COPY, COMPARE_REVEAL_COPY, formatHeaderStatus, formatKeybindingLegend,
  type DecisionChoice,
} from "./copy.js";
import {
  classifyDiff, graphemes, layoutReader, parseReaderMarkdown, renderFlowDraft, terminalText, wrapRanges, wrapWords,
  type ReaderRow,
} from "./reader.js";
import {
  initialDecision, mouseWheelLines, readerMode, readerPair, readerView, updateDecision, updateReader, type DecisionState, type ReaderState,
} from "./state.js";

import type { ReaderMode } from "./reader-mode.js";

export interface Reveal {
  rows: string[];
  agreement: string;
  confirmation: string;
}

export interface ComparisonProps {
  options: Array<{ label: string; markdown: string }>;
  target: string;
  allowApply: boolean;
  initialMode?: ReaderMode;
  savedReveal?: Reveal;
  onSubmit(input: { choice: DecisionChoice; feedback: string; apply: boolean }): Promise<Reveal>;
}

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

function DraftLine({ line, dim, changed }: { line: ReaderRow["left"]; dim: boolean; changed: boolean }) {
  if (!line) return <Text> </Text>;
  return (
    <Text wrap="truncate-end" dimColor={dim} bold={line.heading !== undefined} color={changed ? "yellow" : line.heading ? "cyan" : undefined}>
      {line.spans.length ? line.spans.map(({ text, style }, index) => (
        <Text key={index} bold={style === "bold" || undefined} color={!dim && !changed && style === "code" ? "cyan" : undefined}>{text}</Text>
      )) : " "}
    </Text>
  );
}

function Feedback({ state, width, height }: { state: DecisionState; width: number; height: number }) {
  const inner = Math.max(1, width - 4);
  let offset = 0;
  const rows = state.feedback.split("\n").flatMap((line) => {
    const startOffset = offset;
    offset += line.length + 1;
    return wrapRanges(line, inner).map(({ start, end }) => ({
      text: line.slice(start, end), start: startOffset + start, end: startOffset + end,
    }));
  });
  const cursorRow = Math.max(0, rows.findLastIndex((row) => row.start <= state.cursor));
  const firstRow = state.focus === "feedback" ? Math.max(0, cursorRow - height + 1) : 0;
  return (
    <Box borderStyle="round" borderColor={state.focus === "feedback" ? "cyan" : "gray"} paddingX={1} flexDirection="column" height={height + 2}>
      {!state.feedback && state.focus !== "feedback"
        ? <Text dimColor wrap="truncate-end">{COMPARE_DECISION_COPY.feedbackPlaceholder}</Text>
        : rows.slice(firstRow, firstRow + height).map((row, index) => {
            const cursorOnRow = state.focus === "feedback" && firstRow + index === cursorRow;
            if (!cursorOnRow) return <Text key={row.start} wrap="truncate-end">{row.text || " "}</Text>;
            const position = Math.min(row.text.length, state.cursor - row.start);
            const cursor = graphemes.segment(row.text.slice(position))[Symbol.iterator]().next().value?.segment ?? " ";
            return <Text key={row.start} wrap="truncate-end">{row.text.slice(0, position)}<Text inverse>{cursor}</Text>{row.text.slice(position + cursor.length)}</Text>;
          })}
    </Box>
  );
}

function DecisionDrawer({ state, choices, target, columns, lines, saving, error }: {
  state: DecisionState;
  choices: DecisionChoice[];
  target: string;
  columns: number;
  lines: number;
  saving: boolean;
  error?: string;
}) {
  const activeChoice = choices[state.choiceIndex];
  const editing = state.focus === "feedback";
  const hintBindings = COMPARE_DRAWER_KEYBINDINGS.filter(({ key }) =>
    editing ? key === "Esc" : key !== "Space" || state.canApply);
  const hints = formatKeybindingLegend(hintBindings, columns < 90);
  const hintLines = wrapWords(editing
    ? `${hints}  Tab ${COMPARE_DRAWER_KEYBINDINGS[0].label}  Enter ${COMPARE_DECISION_COPY.newLineHint}`
    : `${hints}  Tab ${COMPARE_DECISION_COPY.feedbackLabel}`, columns);
  const noticeLines = error ? wrapWords(error, columns) : [];
  const choiceHeight = Math.max(1, Math.min(choices.length, lines - 9 - hintLines.length - noticeLines.length));
  const firstChoice = Math.max(0, Math.min(choices.length - choiceHeight, state.choiceIndex - choiceHeight + 1));
  const feedbackHeight = Math.max(1, Math.min(5, lines - choiceHeight - 7 - hintLines.length - noticeLines.length));

  return (
    <Box flexDirection="column" height={lines} overflow="hidden">
      <Text bold color="cyan">{COMPARE_DECISION_COPY.drawerTitle}</Text>
      <Text bold>{COMPARE_DECISION_COPY.winnerPrompt}</Text>
      {choices.slice(firstChoice, firstChoice + choiceHeight).map((choice) => (
        <Text key={choice.id} color={choice === activeChoice ? "cyan" : undefined} bold={choice === activeChoice} wrap="truncate-end">
          {choice === activeChoice ? "› " : "  "}{choice.label}<Text dimColor>  {choice.hint}</Text>
        </Text>
      ))}
      {state.canApply && <Text dimColor={activeChoice.kind !== "option"} wrap="truncate-end">
        {state.apply ? COMPARE_DECISION_COPY.applyToDiskOn : COMPARE_DECISION_COPY.applyToDiskOff} · {terminalText(target)}
      </Text>}
      <Text bold>{COMPARE_DECISION_COPY.feedbackLabel}</Text>
      <Feedback state={state} width={columns} height={feedbackHeight} />
      {saving && <Text>{COMPARE_DECISION_COPY.savingLabel}</Text>}
      {noticeLines.map((line, index) => <Text key={index} color="yellow">{line}</Text>)}
      {hintLines.map((line, index) => <Text key={index} dimColor>{line}</Text>)}
    </Box>
  );
}

function Comparison({ options, target, allowApply, initialMode, savedReveal, onSubmit }: ComparisonProps) {
  const { exit } = useApp();
  const { stdout, write } = useStdout();
  const { columns, lines } = useDimensions();
  const [reader, setReader] = useState<ReaderState>({ active: 0, offset: 0, lens: false, modeOverride: initialMode });
  const [decision, setDecision] = useState(() => initialDecision(0, allowApply));
  const [panel, setPanel] = useState<"reader" | "decision">("reader");
  const [reveal, setReveal] = useState<Reveal | undefined>(savedReveal);
  const [error, setError] = useState<string>();
  const saving = useRef(false);
  const hasOpenedDrawer = useRef(false);
  const pasting = useRef(false);
  const [busy, setBusy] = useState(false);
  const choices = useMemo(() => buildDecisionChoices(options.length), [options.length]);

  useEffect(() => {
    stdout.write("\x1b[?2004h");
    return () => { stdout.write("\x1b[?2004l"); };
  }, [stdout]);

  const flow = readerMode(reader, columns) === "flow";
  const reading = panel === "reader" && !reveal;
  const trackMouse = reading && !flow;
  useEffect(() => {
    if (!trackMouse) return;
    stdout.write("\x1b[?1000h\x1b[?1006h");
    return () => { stdout.write("\x1b[?1000l\x1b[?1006l"); };
  }, [stdout, trackMouse]);

  const mode = readerView(reader, columns);
  const side = mode === "side-by-side";
  const [leftIndex, rightIndex] = readerPair(reader.active, options.length, side);
  const leftWidth = side ? Math.max(1, Math.floor((columns - 3) / 2)) : columns;
  const rightWidth = Math.max(1, columns - leftWidth - 3);
  const markdown = useMemo(() => options.map(({ markdown }) => parseReaderMarkdown(markdown)), [options]);
  const diff = useMemo(() => flow ? [] : classifyDiff(
    markdown[leftIndex].map(({ key }) => key), markdown[rightIndex].map(({ key }) => key),
  ), [flow, markdown, leftIndex, rightIndex]);
  const readerLayout = useMemo(() => layoutReader(
    markdown[leftIndex], markdown[rightIndex], diff, leftWidth, rightWidth, side,
  ), [markdown, leftIndex, rightIndex, diff, leftWidth, rightWidth, side]);
  const flowOutput = useMemo(() => {
    if (!reading || !flow) return null;
    const color = stdout.hasColors?.() ?? true;
    const indexes = reader.stacked ? options.map((_, index) => index) : [reader.active];
    return indexes.map((index) => {
      const against = reader.stacked && index !== 0 ? 0 : (index + 1) % options.length;
      const label = terminalText(options[index].label);
      const banner = color ? `\x1b[1;36m${label}\x1b[0m` : label;
      return `${banner}\n\n${renderFlowDraft(markdown[index], columns, color, reader.lens ? markdown[against] : undefined)}`;
    }).join("\n\n");
  }, [reading, flow, stdout, reader.stacked, reader.active, reader.lens, options, markdown, columns]);
  useEffect(() => {
    if (flowOutput !== null) write(`\x1b[2J\x1b[3J\x1b[H${flowOutput}\n\n`);
  }, [flowOutput, reader.lens, write]);
  const activeOption = options[reader.active];
  const wordCount = useMemo(() => markdown.map((lines) =>
    lines.flatMap(({ spans }) => spans.map(({ text }) => text).join("").match(/\S+/g) ?? []).length), [markdown]);
  const hints = wrapWords(formatKeybindingLegend(undefined, columns < 105), columns);
  const totalLines = readerLayout.rows.length;
  const renderStatus = (currentLine: number) => formatHeaderStatus({
    activeLabel: activeOption.label, viewMode: mode, diffLens: reader.lens,
    wordCount: wordCount[reader.active], currentLine, totalLines,
  });
  const statusHeight = wrapWords(renderStatus(totalLines), columns).length;
  const viewport = Math.max(1, lines - hints.length - statusHeight - 2);
  const maxOffset = Math.max(0, totalLines - viewport);
  const offset = Math.min(reader.offset, maxOffset);
  const status = wrapWords(renderStatus(offset + viewport), columns);

  useInput((input, key) => {
    if (input === "[200~") { pasting.current = true; return; }
    if (input === "[201~") { pasting.current = false; return; }
    const wheel = mouseWheelLines(input);
    if (wheel !== undefined && (!trackMouse || wheel === 0)) return;
    if (saving.current || key.eventType === "release") return;
    if (key.ctrl && input === "c" && !pasting.current) { exit("quit"); return; }
    if (reveal) {
      if (!pasting.current && (input === "q" || key.return)) exit(input === "q" ? "quit" : "next");
      return;
    }
    if (panel === "decision") {
      if (!pasting.current && key.escape) {
        setPanel("reader");
        return;
      }
      if (!pasting.current && key.return && decision.focus === "choices") {
        saving.current = true;
        setBusy(true);
        setError(undefined);
        const choice = choices[decision.choiceIndex];
        void onSubmit({ choice, feedback: decision.feedback, apply: decision.apply }).then(setReveal, (failure: unknown) => {
          setError(failure instanceof Error ? failure.message : String(failure));
          setDecision((value) => ({ ...value, apply: false }));
        }).finally(() => {
          saving.current = false;
          setBusy(false);
        });
        return;
      }
      const paste = pasting.current;
      setDecision((state) => updateDecision(state, input, key, options.length, paste));
      return;
    }
    if (pasting.current) return;
    if (input === "q") { exit("quit"); return; }
    if (key.return || input === "w") {
      setPanel("decision");
      if (!hasOpenedDrawer.current) {
        setDecision(initialDecision(reader.active, allowApply));
        hasOpenedDrawer.current = true;
      } else {
        setDecision((state) => ({ ...state, focus: "choices" }));
      }
      return;
    }
    setReader((state) => updateReader(state, input, key, {
      columns, optionCount: options.length, viewport, maxOffset,
      sections: reader.active === leftIndex ? readerLayout.leftSections : readerLayout.rightSections,
    }));
  });

  if (reveal) {
    return (
      <Box flexDirection="column" height={lines} overflow="hidden">
        <Text bold color="cyan">{COMPARE_REVEAL_COPY.title}</Text>
        {reveal.rows.map((row, index) => <Text key={index}>{terminalText(row)}</Text>)}
        <Text bold>{terminalText(reveal.agreement)}</Text>
        <Text>{terminalText(reveal.confirmation)}</Text>
        <Text dimColor>{COMPARE_REVEAL_COPY.exitHint}</Text>
      </Box>
    );
  }
  if (panel === "decision") {
    return <DecisionDrawer state={decision} choices={choices} target={target} columns={columns} lines={lines} saving={busy} error={error} />;
  }

  if (flow) {
    const focus = reader.stacked ? COMPARE_FLOW_COPY.allOptions : activeOption.label;
    return (
      <Box flexDirection="column" height={2}>
        <Text bold wrap="truncate-end">{focus} · {COMPARE_FLOW_COPY.mode} · {COMPARE_HEADER_COPY.diffLens[reader.lens ? "on" : "off"]}</Text>
        <Text dimColor wrap="truncate-end">{columns < 65 ? COMPARE_FLOW_COPY.compactControls : COMPARE_FLOW_COPY.controls}</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" height={lines} overflow="hidden">
      <Text bold color="cyan" wrap="truncate-end">{COMPARE_HEADER_COPY.title} · {COMPARE_HEADER_COPY.blindBadge} · {terminalText(target)}</Text>
      <Box>
        <Box width={leftWidth}><Text bold color={reader.active === leftIndex ? "cyan" : undefined}>{options[leftIndex].label}</Text></Box>
        {side && <><Text dimColor> │ </Text><Text bold color={reader.active === rightIndex ? "cyan" : undefined}>{options[rightIndex].label}</Text></>}
      </Box>
      <Box height={viewport} flexDirection="column" overflow="hidden">
        {readerLayout.rows.slice(offset, offset + viewport).map((row, index) => {
          const dim = reader.lens && !row.changed;
          const changed = reader.lens && row.changed;
          return <Box key={offset + index} height={1} flexShrink={0}>
            <Box width={leftWidth}><DraftLine line={row.left} dim={dim} changed={changed} /></Box>
            {side && <><Text dimColor> │ </Text><Box width={rightWidth}><DraftLine line={row.right} dim={dim} changed={changed} /></Box></>}
          </Box>;
        })}
      </Box>
      {status.map((line, index) => <Text key={index} bold>{line}</Text>)}
      {hints.map((line, index) => <Text key={index} dimColor>{line}</Text>)}
    </Box>
  );
}

export async function runComparison(props: ComparisonProps): Promise<"next" | "quit"> {
  const app = render(<Comparison {...props} />, { incrementalRendering: true, exitOnCtrlC: false });
  try {
    const result = await app.waitUntilExit();
    return result === "next" ? "next" : "quit";
  } finally {
    app.cleanup();
  }
}
