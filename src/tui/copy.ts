import type { HumanReviewVerdict } from "../types.js";

export type CompareViewMode = "single" | "side-by-side";

export type CompareDecisionChoiceId = "option" | "tie";

export interface ProvenanceRow {
  label: string;
  candidateNumber: number;
  model?: string;
  source?: string;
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
  emptyState: "No multi-candidate draft run found under .proser/state/runs.",
} as const;

export const COMPARE_REVIEW_COPY = {
  flow: "Flow",
  stacked: "Stacked",
  feedback: "Shared feedback",
  annotations: "Annotations",
  saveNote: "[ Save ↵ ]",
  skip: "[ Skip ]",
  submit: "[ Submit Ctrl+↵ ]",
  cancel: "[ Cancel Esc ]",
  delete: "[×]",
  tie: "Tie",
  verdictRequired: "Choose A, B, or No winner (or add feedback/annotations).",
  submitting: "Submitting review…",
  composerHints: "Shift+↵ New line · ↵ Save · Esc Back",
  ideHints: "Tab Controls · Ctrl+Enter Submit · Esc Shortcuts · Click/drag lines to annotate",
  flowHints: "1/2 Option · S Stack · D Diff · F Viewport · I Feedback · ↵ Verdict · Q Quit",
  compactFlowHints: "1/2 · S Stack · D Diff · F Pane · I Note · ↵ Vote · Q",
  shortcutHints: "1/2 Option · S Stack · D Diff · F Flow · I Feedback · Enter Verdict · Q Quit",
} as const;

export function formatComparisonRound(round: number, total?: number): string {
  return `Round ${round}${total === undefined ? "" : ` of ${total}`}`;
}

export function formatAnnotationPassage(option: "A" | "B", start: number, end: number, quote: string): string {
  return `Option ${option} L${start}${end === start ? "" : `-${end}`}: "${quote}"`;
}

export function formatVerdictRadio(verdict: HumanReviewVerdict, selected: boolean): string {
  return `(${selected ? "●" : " "}) ${verdict === "tie" ? COMPARE_REVIEW_COPY.tie : verdict === "none" ? "No winner" : verdict}`;
}

export const COMPARE_REVEAL_COPY = {
  title: "Blind provenance reveal",
  judgeAgreement: {
    agreed: "Agreed with judge",
    overrode: "Overrode judge",
    neutral: "No single winner",
  },
  winnerTag: "Your pick",
  judgePickTag: "Judge pick",
  tiePick: "Your pick: Tie",
  nonePick: "Your pick: No winner",
  noJudgePick: "No judge pick recorded",
  savedPrefix: "Review saved",
  savedNoDiskSuffix: " (no files modified).",
  legacyAppliedSuffix: " (legacy review applied to disk).",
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

export function formatProvenanceLine(row: ProvenanceRow): string {
  const parts = [`${row.label} -> Candidate ${row.candidateNumber}`];
  if (row.model) {
    parts.push(row.model);
  }
  if (row.source) parts.push(row.source);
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
  if (params.decisionKind !== "option" || params.pickedOptionIndex === undefined || params.judgeWinnerIndex === undefined) {
    return COMPARE_REVEAL_COPY.judgeAgreement.neutral;
  }
  return params.pickedOptionIndex === params.judgeWinnerIndex
    ? COMPARE_REVEAL_COPY.judgeAgreement.agreed
    : COMPARE_REVEAL_COPY.judgeAgreement.overrode;
}
