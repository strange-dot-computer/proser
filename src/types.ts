export type RoleName =
  | "researcher"
  | "planner"
  | "writer"
  | "verifier"
  | "coldReader"
  | "critic"
  | "tasteObserver"
  | "lintScanner"
  | "lintModerator";

export type ReasoningEffort = "none" | "low" | "medium" | "high";

export type KnownDocSurface =
  | "readme"
  | "guide"
  | "quickstart"
  | "tutorial"
  | "landing"
  | "release";

export type DocSurface = KnownDocSurface | (string & {});

export type ResearchMode = "host" | "local" | "auto";

export type WriterLifecycleMode = "continue" | "fresh_doc" | "fresh_section";

export type LifecycleOverride = "continue" | "fresh" | "clean_slate" | "section";

export type GuidePathConfig = string | string[];

export interface ProserGuidesConfig {
  product?: GuidePathConfig;
  taste?: GuidePathConfig;
  editorial?: GuidePathConfig;
  curator?: GuidePathConfig;
  planner?: GuidePathConfig;
  plan?: GuidePathConfig;
  writer?: GuidePathConfig;
  review?: GuidePathConfig;
  coldReader?: GuidePathConfig;
  surfaces?: Record<string, GuidePathConfig>;
}

export interface ProserLintConfig {
  forbidHeadingTrailingPeriod?: boolean;
  headingKeywords?: string[];
  repeatedOpenerMinRun?: number;
  requireFrontmatter?: boolean;
  requireDefaultSections?: boolean;
  forbidImperativeHeadings?: boolean;
  requireCoreTakeaways?: boolean;
  maxTakeawaysPerSection?: number;
  forbidEmDash?: boolean;
  forbidPlanEmDash?: boolean;
  maxPlanLines?: number;
  bannedPatterns?: string[];
  coldOpenJargon?: string[];
  maxParagraphWords?: number;
}

export interface ProserScanConfig {
  include?: string[];
  exclude?: string[];
}

export interface ProserReviewConfig {
  lintPipeline?: boolean;
  lintStrategy?: "auto" | "single_pass" | "clustered" | "fanout";
  lintModeration?: boolean;
  preFlightGate?: boolean;
  maxRepairPasses?: number;
  classifierTriage?: boolean;
  coldReader?: boolean;
  verifier?: boolean;
  editorialCritic?: boolean;
  autoRepair?: boolean;
}

export interface PiDelegationModel {
  provider?: string;
  model?: string;
  thinking?: string;
}

export interface ProserSubagentTargetConfig extends PiDelegationModel {
  type?: "pi" | "pi-ai" | "paseo" | "command";
  command?: string[];
  mode?: string;
  workspace?: string;
  host?: string;
  waitTimeout?: string;
}

export interface ProserSubagentsConfig extends ProserSubagentTargetConfig {
  coding?: Omit<ProserSubagentTargetConfig, "type"> & { type?: "pi" | "paseo" | "command" };
  exploration?: ProserSubagentTargetConfig;
}

export interface ProserWriterConfig {
  allowCodeRead?: boolean;
  /** Allow Fresh Writer to call read_doc (unrestricted) and exploration_agent (capped at 3) during drafting. */
  allowResearchTools?: boolean;
  maxSessionTurns?: number;
  includeFullPeerDocs?: boolean;
  maxSteerChars?: number;
}

export interface ProserAlignmentCoachConfig {
  /** Enable pre-filtered Alignment Co-Agent whispers and preference capture (default: true). */
  enabled?: boolean;
  /** Show whispered alignment notes in the Pi UI (default: true). */
  displayWhispers?: boolean;
}

export interface RoleModelConfig {
  provider?: string;
  model?: string;
  reasoning?: ReasoningEffort;
}

export interface ResolvedRoleModelConfig {
  provider: string;
  model: string;
  reasoning: ReasoningEffort;
}

export interface DocConfig {
  target: string;
  surface: DocSurface;
  plan?: string;
  exemplar?: string;
  peerDocs?: string[];
}

export interface ProserIntentGuardConfig {
  /** Enable semantic intent classification on native bash and non-doc read calls (default: true). */
  enabled?: boolean;
  /** Optional classifier or fast chat provider (e.g. "opencode", "vercel-ai-gateway", "typesafe", "google-ai-ultra"). */
  provider?: string;
  /** Optional classifier or fast chat model ID (e.g. "jev-1.14", "jev-1.13-free", "typesafe-ai/jev", "gemini-3.5-flash-lite"). */
  model?: string;
  /** Minimum probability/confidence to enforce a non-safe classification (default: 0.55). */
  minConfidence?: number;
}

export interface ProserConfig {
  defaults: {
    provider?: string;
    model?: string;
  };
  roles: Record<RoleName, RoleModelConfig>;
  docs: Record<string, DocConfig>;
  researchMode?: ResearchMode;
  subagents?: ProserSubagentsConfig;
  intentGuard?: ProserIntentGuardConfig;
  alignmentCoach?: ProserAlignmentCoachConfig;
  review?: ProserReviewConfig;
  writer?: ProserWriterConfig;
  guides?: ProserGuidesConfig;
  lint?: ProserLintConfig;
  scan?: ProserScanConfig;
}

export interface WriterGap {
  section?: string;
  question: string;
  blocking: boolean;
}

export type InitMode = "adopt" | "fresh";

export interface ModelOverrideOptions {
  provider?: string;
  model?: string;
}

export interface DocStateEntry {
  target: string;
  lastCompiledHash: string;
  lastCompiledAt: string;
  lastPlanHash?: string;
  writerSessionId?: string;
  writerTurnCount?: number;
  consecutiveTonalRevisions?: number;
  lastReviewFlags?: string[];
}

export interface ProserState {
  docs: Record<string, DocStateEntry>;
}

export interface ScanLintIssue {
  kind: "broken-link" | "em-dash" | "duplicate-heading" | "banned-pattern" | "repeated-opener" | "heading-trailing-period" | "unformatted-keyword-heading";
  line: number;
  message: string;
  detail?: string;
}

export interface DocInventoryEntry {
  path: string;
  anchors: string[];
}

export interface PackageMetadata {
  name?: string;
  description?: string;
  bin?: string | Record<string, string>;
  exports?: unknown;
  engines?: Record<string, string>;
}

export interface ProseTelemetryReport {
  wordCount: number;
  paragraphWordCounts: number[];
  maxParagraphWords: number;
  sentenceLengthStdDev: number;
  contractionRatio: number;
  repeatedOpeners: Array<{ opener: string; count: number; lines: number[] }>;
  advisoryFlags: Array<{
    kind: "cold-open-jargon" | "verbless-wh-description" | "enumerative-lead-in"
      | "formal-logic-verb" | "dense-paragraph";
    line: number;
    excerpt: string;
    message: string;
  }>;
}

export interface PeerDocManifest {
  path: string;
  route?: string;
  title: string;
  headings: string[];
  summary: string;
}

export interface ScanSnapshot {
  scannedAt: string;
  gitHead: string | null;
  gitDirty: boolean;
  packageMeta: PackageMetadata | null;
  markdownDocs: DocInventoryEntry[];
  targetPath: string;
  targetExists: boolean;
  lintIssues: ScanLintIssue[];
  proseTelemetry?: ProseTelemetryReport;
}

export interface FactCard {
  id: string;
  question: string;
  answer: string;
  userFacingSnippet?: string;
  provenance: string[];
  commitSha: string | null;
  updatedAt: string;
}

export type FactualVerdictStatus =
  | "verified"
  | "stale"
  | "unshipped"
  | "broken-link"
  | "uncertain";

export interface FactualVerdict {
  claim: string;
  status: FactualVerdictStatus;
  detail: string;
  sourceAnchor?: string;
  line?: number;
}

export type ColdReadVerdictStatus =
  | "blocking-friction"
  | "unearned-jargon"
  | "cadence-drop"
  | "dead-weight"
  | "ok";

export interface ColdReadVerdict {
  status: ColdReadVerdictStatus;
  section?: string;
  detail: string;
}

export type EditorialCritiqueCategory =
  | "structure"
  | "framing"
  | "caveat"
  | "altitude"
  | "jargon"
  | "voice";

export type ReviewerPillar =
  | "altitude"
  | "voice_anti_slop"
  | "grounding"
  | "concision";

export type RubricTier = 1 | 2 | 3 | 4 | 5;

export type ReviewerPillarScores = Record<ReviewerPillar, RubricTier>;

export type PairwiseMargin = "A++" | "A+" | "tie" | "B+" | "B++";


export type SlopTriageDefectKind =
  | "essay_preamble"
  | "false_binary"
  | "ste_staccato"
  | "jargon_before_payoff"
  | "bolted_on_caveat";

export interface SlopTriageFlaggedParagraph {
  paragraphIndex: number;
  labels: Partial<Record<SlopTriageDefectKind, number>>;
  excerpt?: string;
}

export interface SlopTriageScores {
  scores: Partial<Record<SlopTriageDefectKind, number>>;
  flaggedParagraphs?: SlopTriageFlaggedParagraph[];
}

export interface EditorialCritiqueFinding {
  category: EditorialCritiqueCategory;
  pillar?: ReviewerPillar;
  section?: string;
  quote?: string;
  detail: string;
  suggestion: string;
}

export interface ReviewerLintWarning {
  severity?: "blocking" | "advisory";
  rule?: string;
  section?: string;
  quote: string;
  detail: string;
  suggestion: string;
}

export interface PreferenceSignal {
  id: string;
  status: "met" | "violated";
}

export interface PreferenceAttribution {
  id: string;
  favored: "A" | "B" | "neither";
  note?: string;
}

export interface EditorialCritique {
  status: "pass" | "critique";
  pillars: ReviewerPillarScores;
  summary: string;
  findings: EditorialCritiqueFinding[];
  lintWarnings?: ReviewerLintWarning[];
  preferenceSignals?: PreferenceSignal[];
}

export interface PairwiseReviewResult {
  winner: "A" | "B" | "tie" | "none";
  positionSwappedAgreement: boolean;
  scoresA: ReviewerPillarScores;
  scoresB: ReviewerPillarScores;
  averageA: number;
  averageB: number;
  rationale: string;
  remainingDefects: EditorialCritiqueFinding[];
  lintWarnings?: ReviewerLintWarning[];
  preferenceAttribution?: PreferenceAttribution[];
}

export interface VerdictRecord {
  docSlug: string;
  compiledAt: string;
  commitSha: string | null;
  factual: FactualVerdict[];
  coldRead: ColdReadVerdict[];
  critic?: EditorialCritique;
}

export type CompileDirectiveMode =
  | "continue"
  | "fresh_doc"
  | "fresh_section"
  | "full"
  | "section"
  | "none"
  | "needs_research";

export interface SuggestedGuidance {
  target: "taste" | "editorial" | "writer" | "review" | `surface:${string}`;
  principle: string;
  rationale: string;
}

export interface CompileDirective {
  mode: CompileDirectiveMode;
  anchored?: boolean;
  targetSection?: string;
  steerPrompt?: string;
  background?: string;
  peerDocs?: string[];
  researchQuestions?: string[];
  questions?: string[];
  suggestedGuidance?: SuggestedGuidance[];
  summary?: string;
  tonalCorrection?: boolean;
}

export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  thoughtSignature?: string;
}

export type LlmMessage =
  | {
      role: "user";
      content: string;
      timestamp?: number;
    }
  | {
      role: "assistant";
      content: string;
      toolCalls?: LlmToolCall[];
      timestamp?: number;
    }
  | {
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      content: string;
      isError?: boolean;
      timestamp?: number;
    };

export interface LlmRequest {
  role: RoleName;
  provider: string;
  model: string;
  reasoning: ReasoningEffort;
  systemPrompt: string;
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  maxTokens?: number;
  temperature?: number;
  sessionId?: string;
}

export interface LlmResponse {
  text: string;
  toolCalls: LlmToolCall[];
  stopReason: string;
  usage?: {
    input: number;
    output: number;
    totalTokens: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
}

export interface LlmClient {
  supportsPromptCache?(provider: string, model: string): boolean;
  complete(request: LlmRequest): Promise<LlmResponse>;
}

export interface ReviseOptions extends ModelOverrideOptions {
  repoRoot: string;
  doc: string;
  rawUserFeedback: string;
  verifiedFacts?: string;
  initMode?: InitMode;
  researchMode?: ResearchMode;
  lifecycleOverride?: LifecycleOverride;
  modeOverride?: "full" | "section";
  targetSectionOverride?: string;
  runVerify?: boolean;
  runColdRead?: boolean;
  autoRepair?: boolean;
  skipVerify?: boolean;
  llm: LlmClient;
}

export interface ReviseResult {
  docSlug: string;
  targetPath: string;
  planPath: string | null;
  initMode: InitMode | null;
  directive: CompileDirective;
  writerLifecycle: WriterLifecycleMode | null;
  writerTurnCount: number;
  manualEditDetected: boolean;
  writerGapResolutionRan: boolean;
  writerGaps: WriterGap[];
  autoRepairRan: boolean;
  planDiff: string;
  docDiff: string;
  postScan: ScanSnapshot | null;
  verdicts: VerdictRecord | null;
  researchQuestions: string[];
  openQuestions: string[];
  suggestedGuidance: SuggestedGuidance[];
}

export type RepoGuidePromotionTarget = "taste" | "writer" | "review" | "product" | "surface";

export interface ShadowRubricEntry {
  id: string;
  title: string;
  rule: string;
  target?: RepoGuidePromotionTarget;
  status: "hypothesis" | "active" | "promoted";
  source: "chat_critique" | "manual_ide_diff" | "blind_ab";
  evidenceCount: number;
  confidence: number;
  surfaces?: string[];
  notes?: string[];
  updatedAt: string;
}

export type TasteSignalClass = "engage_coach" | "one_off_fact" | "logistics";

export type ShadowRubricMutation =
  | {
      kind: "add";
      explicit?: boolean;
      integratedContent?: string;
      entry: Omit<ShadowRubricEntry, "status" | "evidenceCount" | "confidence" | "updatedAt" | "notes">;
    }
  | { kind: "refine"; id: string; rule: string; title?: string; target?: RepoGuidePromotionTarget; surfaces?: string[]; explicit?: boolean; integratedContent?: string; sourceContent?: string }
  | { kind: "reinforce"; id: string }
  | { kind: "note"; id: string; note: string }
  | { kind: "drop"; id: string; reason?: string };

export type HumanReviewOption = "A" | "B" | "C";

export interface HumanReviewCandidate {
  rank: number;
  file: string;
  model: string | null;
  source: string | null;
  average: number | null;
  angle: string | null;
}

export type HumanReviewVerdict = "A" | "B" | "tie" | "none";

export interface HumanReviewAnnotation {
  id: string;
  option: "A" | "B";
  startLine: number;
  endLine: number;
  quote: string;
  note: string;
}

export interface HumanReviewRound {
  reviewedAt: string;
  winner: HumanReviewVerdict;
  winningCandidateRank: number | null;
  blindMapping: Record<"A" | "B", HumanReviewCandidate>;
  judgeWinnerRank: number | null;
  agreedWithJudge: boolean | null;
  feedback: string;
  annotations?: HumanReviewAnnotation[];
  ingestedAt?: string;
}

export interface HumanReviewRecord extends Omit<HumanReviewRound, "winner" | "blindMapping"> {
  runDir: string;
  target: string;
  section: string | null;
  span?: string | null;
  block?: string | null;
  winner: HumanReviewOption | "tie" | "blend" | "none";
  appliedToDoc: boolean;
  blindMapping: Partial<Record<HumanReviewOption, HumanReviewCandidate>>;
  followUpRounds?: HumanReviewRound[];
  followUpSkipped?: true;
}

export interface CompiledReviewRule {
  id: string;
  rule: string;
  kind: "deterministic" | "focused_scan" | "macro_reviewer";
  lens?: string;
  check?: "heading-trailing-period" | "unformatted-keyword-heading" | "repeated-opener" | "em-dash" | "banned-pattern";
  patterns?: string[];
  keywords?: string[];
  minRun?: number;
}
export interface CompiledReviewPlan {
  hash: string;
  rules: CompiledReviewRule[];
}
export interface LintFinding extends ReviewerLintWarning {
  severity: "blocking" | "advisory";
}
export interface LintPipelineResult {
  deterministic: ScanLintIssue[];
  findings: LintFinding[];
  warnings: string[];
  dropped: { id: string; quote: string; reason: string }[];
  plan?: { hash: string; cached: boolean; deterministicCount: number; focusedCount: number; macroCount: number };
  models?: { scanner?: string; moderator?: string };
  strategy?: "single_pass" | "clustered" | "fanout";
}


export type PatchOperation = {
  explore_ref?: string;
  with_text?: string;
} & (
  | { op: "replace_span"; span: string }
  | { op: "replace" | "delete" | "insert_before" | "insert_after" | "move"; target: string; before?: string; after?: string }
);
