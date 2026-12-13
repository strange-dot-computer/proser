export type CompareViewMode = "single" | "side-by-side";

export type CompareDecisionChoiceId = "option" | "tie" | "blend" | "none";

export interface KeybindingHint {
  key: string;
  label: string;
  shortLabel?: string;
}

export interface DecisionChoice {
  id: string;
  kind: CompareDecisionChoiceId;
  optionIndex?: number;
  label: string;
  hint: string;
}

export interface ProvenanceRow {
  label: string;
  candidateNumber: number;
  model?: string;
  judgeScore?: number | null;
  isWinner?: boolean;
  isJudgePick?: boolean;
}

export const COMPARE_HEADER_COPY = {
  title: "proser compare",
  blindBadge: "Blind review",
  viewMode: {
    single: "Single",
    "side-by-side": "Side-by-side",
  } satisfies Record<CompareViewMode, string>,
  diffLens: {
    on: "Diff: On",
    off: "Diff: Off",
  },
  emptyState: "No multi-candidate draft run found to compare.",
  loadingState: "Loading candidate drafts...",
} as const;

export const COMPARE_KEYBINDINGS: readonly KeybindingHint[] = [
  { key: "f", label: "Flow view", shortLabel: "Flow" },
  { key: "Tab", label: "Toggle view", shortLabel: "View" },
  { key: "<-/->", label: "Cycle options", shortLabel: "Options" },
  { key: "j/k/PgUp/PgDn", label: "Scroll", shortLabel: "Scroll" },
  { key: "[/]", label: "Section jump", shortLabel: "Section" },
  { key: "d", label: "Diff lens", shortLabel: "Diff" },
  { key: "Enter", label: "Decide", shortLabel: "Decide" },
  { key: "q", label: "Quit", shortLabel: "Quit" },
];

export const COMPARE_FLOW_COPY = {
  mode: "Flow",
  allOptions: "All options",
  controls: "1/2/3 Option · a Stack all · d Diff · f Viewport · Enter Decide · q Quit",
  compactControls: "1-3 · a All · d Diff · f View · ↵ Decide · q",
} as const;

export const COMPARE_DRAWER_KEYBINDINGS: readonly KeybindingHint[] = [
  { key: "Up/Down", label: "Choose outcome" },
  { key: "Space", label: "Toggle apply to disk" },
  { key: "Enter", label: "Save decision" },
  { key: "Esc", label: "Back to drafts" },
];

export const COMPARE_DECISION_COPY = {
  drawerTitle: "Record decision & feedback",
  winnerPrompt: "Which option serves the reader best?",
  tieLabel: "Tie",
  tieHint: "Equally strong; no clear winner",
  blendLabel: "Blend / Mix",
  blendHint: "Combine elements across options in the next pass",
  noneLabel: "None - keep current",
  noneHint: "Leave the current document unchanged",
  feedbackLabel: "Feedback note (optional)",
  feedbackPlaceholder: "What worked, what missed, or what to blend next...",
  applyToDiskLabel: "Apply selected option to disk",
  applyToDiskOn: "[x] Apply selected option to disk",
  applyToDiskOff: "[ ] Apply selected option to disk",
  submitLabel: "Save decision",
  savingLabel: "Saving decision...",
  newLineHint: "New line",
  cancelLabel: "Cancel",
} as const;

export const COMPARE_REVEAL_COPY = {
  title: "Blind provenance reveal",
  judgeAgreement: {
    agreed: "Agreed with judge",
    overrode: "Overrode judge",
    neutral: "No single winner",
    keptCurrent: "Kept current draft",
  },
  winnerTag: "Your pick",
  judgePickTag: "Judge #1",
  savedPrefix: "Decision saved",
  appliedToDiskSuffix: "and applied to disk",
  keptOnDiskSuffix: "(current file kept on disk)",
  exitHint: "Press q or Enter to exit",
} as const;

export function blindOptionLetter(index: number): string {
  const safeIndex = Math.max(0, Math.floor(index));
  if (safeIndex < 26) {
    return String.fromCharCode(65 + safeIndex);
  }
  return String(safeIndex + 1);
}

export function blindOptionLabel(index: number): string {
  return `Option ${blindOptionLetter(index)}`;
}

export function formatWordCount(words: number): string {
  const count = Math.max(0, Math.round(words));
  return `${count} ${count === 1 ? "word" : "words"}`;
}

export function formatScrollPosition(currentLine: number, totalLines: number): string {
  const safeTotal = Math.max(1, Math.floor(totalLines));
  const clamped = Math.min(safeTotal, Math.max(1, Math.floor(currentLine)));
  const percent = Math.round((clamped / safeTotal) * 100);
  return `L${clamped}/${safeTotal} (${percent}%)`;
}

export function formatHeaderStatus(params: {
  activeLabel: string;
  viewMode: CompareViewMode;
  diffLens: boolean;
  wordCount: number;
  currentLine: number;
  totalLines: number;
}): string {
  const parts = [
    params.activeLabel,
    COMPARE_HEADER_COPY.viewMode[params.viewMode],
    params.diffLens ? COMPARE_HEADER_COPY.diffLens.on : COMPARE_HEADER_COPY.diffLens.off,
    formatWordCount(params.wordCount),
    formatScrollPosition(params.currentLine, params.totalLines),
  ];
  return parts.join(" | ");
}

export function formatKeybindingLegend(
  hints: readonly KeybindingHint[] = COMPARE_KEYBINDINGS,
  compact = false,
): string {
  return hints
    .map((hint) => `${hint.key} ${compact && hint.shortLabel ? hint.shortLabel : hint.label}`)
    .join("  ");
}

export function buildDecisionChoices(optionCount: number): DecisionChoice[] {
  const safeCount = Math.max(1, Math.floor(optionCount));
  const choices: DecisionChoice[] = [];
  for (let i = 0; i < safeCount; i++) {
    const label = blindOptionLabel(i);
    choices.push({
      id: `option-${i}`,
      kind: "option",
      optionIndex: i,
      label,
      hint: `Pick ${label} as the winner`,
    });
  }
  choices.push(
    {
      id: "tie",
      kind: "tie",
      label: COMPARE_DECISION_COPY.tieLabel,
      hint: COMPARE_DECISION_COPY.tieHint,
    },
    {
      id: "blend",
      kind: "blend",
      label: COMPARE_DECISION_COPY.blendLabel,
      hint: COMPARE_DECISION_COPY.blendHint,
    },
    {
      id: "none",
      kind: "none",
      label: COMPARE_DECISION_COPY.noneLabel,
      hint: COMPARE_DECISION_COPY.noneHint,
    },
  );
  return choices;
}

export function formatProvenanceLine(row: ProvenanceRow): string {
  const parts = [`${row.label} -> Candidate ${row.candidateNumber}`];
  if (row.model) {
    parts.push(row.model);
  }
  if (typeof row.judgeScore === "number" && Number.isFinite(row.judgeScore)) {
    parts.push(`judge ${row.judgeScore.toFixed(1)}/5`);
  }
  const tags: string[] = [];
  if (row.isWinner) tags.push(COMPARE_REVEAL_COPY.winnerTag);
  if (row.isJudgePick) tags.push(COMPARE_REVEAL_COPY.judgePickTag);
  if (tags.length > 0) {
    parts.push(`[${tags.join(", ")}]`);
  }
  return parts.join(" | ");
}

export function formatJudgeAgreement(params: {
  decisionKind: CompareDecisionChoiceId;
  pickedOptionIndex?: number;
  judgeWinnerIndex?: number;
}): string {
  if (params.decisionKind === "none") {
    return COMPARE_REVEAL_COPY.judgeAgreement.keptCurrent;
  }
  if (params.decisionKind !== "option" || params.pickedOptionIndex === undefined || params.judgeWinnerIndex === undefined) {
    return COMPARE_REVEAL_COPY.judgeAgreement.neutral;
  }
  return params.pickedOptionIndex === params.judgeWinnerIndex
    ? COMPARE_REVEAL_COPY.judgeAgreement.agreed
    : COMPARE_REVEAL_COPY.judgeAgreement.overrode;
}

export function formatSavedConfirmation(params: {
  decisionLabel: string;
  appliedToDisk: boolean;
  targetPath?: string;
}): string {
  const targetSuffix = params.targetPath ? `: ${params.targetPath}` : "";
  if (params.appliedToDisk) {
    return `${COMPARE_REVEAL_COPY.savedPrefix} (${params.decisionLabel}) ${COMPARE_REVEAL_COPY.appliedToDiskSuffix}${targetSuffix}.`;
  }
  return `${COMPARE_REVEAL_COPY.savedPrefix} (${params.decisionLabel}) ${COMPARE_REVEAL_COPY.keptOnDiskSuffix}.`;
}
