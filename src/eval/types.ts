import type { DraftDispatchStrategy, LlmClient, LlmMessage, ModelOverrideOptions, PeerDocManifest, ShadowRubricEntry } from "../types.js";

export type CorpusRepo = string;
export type TranscriptSource = "codex" | "antigravity" | "pi";
export type MiningTier = "S" | "M" | "L";
export type EvalSplit = "dev" | "holdout";
export type EvalTrack = "A" | "B";
export type TurnDepthBucket = "early" | "mid" | "late";

export interface IndexedSession {
  sessionId: string;
  repo: CorpusRepo;
  source: TranscriptSource;
  transcriptPath: string;
  userTurns: number;
  docMentions: number;
  writeSignalDensity: number;
}

export interface CorpusIndex {
  sessions: IndexedSession[];
}

export interface FeedbackWindow {
  id: string;
  sessionId: string;
  repo: CorpusRepo;
  docPath: string;
  turnIndex: number;
  draftBeforeExcerpt: string;
  userCritiqueVerbatim: string;
  draftAfterExcerpt: string;
}

export interface ExtractedRecord {
  id: string;
  repo: CorpusRepo;
  docPath: string;
  surface: string;
  rejectedExcerpt: string;
  userCritiqueVerbatim: string;
  acceptedExcerpt: string;
  failureTags: string[];
  generalizability: "durable_taste" | "project_specific" | "one_off_fact";
  tensionAxis?: string;
}

export interface MiningLimits {
  maxSessions: number;
  maxWindows: number;
  maxTokens: number;
}

export interface IndexCorpusOptions {
  repoRoot: string;
  homeDir?: string;
  repos?: readonly string[];
}

export interface ExtractCorpusOptions extends Partial<MiningLimits>, ModelOverrideOptions {
  repoRoot: string;
  windows: readonly FeedbackWindow[];
  repos?: readonly string[];
  tier?: MiningTier;
  llm?: LlmClient;
}

export interface ExtractionResult {
  attemptedWindows: number;
  skippedInvalidWindows: number;
  reservedInputTokens: number;
  records: ExtractedRecord[];
  processedWindowIds: string[];
}

export interface CalibrationPair {
  id: string;
  repo: CorpusRepo;
  docPath: string;
  surface: string;
  split: EvalSplit;
  quoteHash: string;
  rejectedExcerpt: string;
  acceptedExcerpt: string;
  userCritiqueVerbatim: string;
  failureTags: string[];
  generalizability: "durable_taste" | "project_specific" | "one_off_fact";
  tensionAxis?: string;
}

export interface CalibrationPairSet {
  version: 1;
  generatedAt: string;
  counts: {
    total: number;
    dev: number;
    holdout: number;
    byRepo: Record<CorpusRepo, number>;
  };
  pairs: CalibrationPair[];
}

export interface SlopPatternEntry {
  tag: string;
  count: number;
  repos: CorpusRepo[];
  surfaces: string[];
  sampleRejectedExcerpts: string[];
  sampleCritiques: string[];
  tensionAxes: string[];
}

export interface SlopPatternBank {
  version: 1;
  generatedAt: string;
  minOccurrences: number;
  sourceSplit: "dev";
  patterns: SlopPatternEntry[];
}

export interface DynamicCriterion {
  id: string;
  name: string;
  description: string;
  weight: number;
  passSignal: string;
  failSignal: string;
}

export interface FixtureCritiqueTurn {
  turn: number;
  userCritiqueVerbatim: string;
  targetFailureTags: string[];
  expectedShift: string;
  tensionAxis?: string;
  turnDepthBucket?: TurnDepthBucket;
}

export interface FixtureDeterministicChecks {
  maxWords?: number;
  minWords?: number;
  maxParagraphWords?: number;
  forbidEmDash?: boolean;
  bannedPatterns?: string[];
  coldOpenJargon?: string[];
  requiredFacts?: string[];
  forbiddenClaims?: string[];
}

export interface FixtureTrackAConfig {
  prompt: string;
  seedDoc?: string;
  lockedInvariants: string[];
}

export interface FixtureTrackBConfig {
  initialDraft: string;
  critiqueTurns: FixtureCritiqueTurn[];
}

export interface EvalFixture {
  version: 1;
  id: string;
  title: string;
  repo: CorpusRepo;
  docPath: string;
  surface: string;
  split: EvalSplit;
  tracks: EvalTrack[];
  audience: string;
  goal: string;
  facts: string[];
  peerDocs: PeerDocManifest[];
  goldenExemplar: string;
  dynamicCriteria: DynamicCriterion[];
  deterministicChecks: FixtureDeterministicChecks;
  trackA: FixtureTrackAConfig;
  trackB?: FixtureTrackBConfig;
  referenceExcerpt?: string;
}

export interface ConsolidateCorpusOptions {
  repoRoot: string;
  /** Output directory for consolidated assets. Defaults to `<repoRoot>/.proser/state/evals/corpus`. */
  outputDir?: string;
  /** Extracted records to consolidate. If omitted, reads `<repoRoot>/.proser/state/evals/corpus/extracted.jsonl`. */
  records?: readonly ExtractedRecord[];
  /** Optional explicit split overrides keyed by `<repo>::<normalizedDocPath>`.  */
  splitOverrides?: Readonly<Record<string, EvalSplit>>;
  holdoutRepos?: readonly string[];
  /** Minimum dev-split occurrences for a failure tag to enter `slop-patterns.json` (default: 3). */
  minSlopOccurrences?: number;
}

export interface ConsolidationResult {
  outputDir: string;
  calibrationPairsPath: string;
  slopPatternsPath: string;
  exemplarPaths: string[];
  fixturePaths: string[];
  pairs: CalibrationPair[];
  slopPatterns: SlopPatternBank;
  fixtures: EvalFixture[];
  deduplicatedCount: number;
  addedCount: number;
  splitCounts: {
    dev: number;
    holdout: number;
  };
}

export interface LoadEvalFixturesOptions {
  holdoutRepos?: readonly string[];
  split?: EvalSplit;
  repo?: CorpusRepo;
  track?: EvalTrack;
  ids?: readonly string[];
}

export interface LoadCalibrationPairsOptions {
  holdoutRepos?: readonly string[];
  split?: EvalSplit;
  repo?: CorpusRepo;
}

export const EVAL_VARIANTS = [
  "v0_raw_model", "v1_v02_writer", "v2_compressed_reviewer",
  "v3_fork_fresh_pairwise", "v4_shadow_rubric", "v4_shadow_in_writer",
] as const;

export type EvalVariantId = typeof EVAL_VARIANTS[number];

export interface EvalModel {
  provider: string;
  model: string;
  family?: string;
}

export interface EvalDraft {
  markdown: string;
  generatorModels: EvalModel[];
  forkFresh?: { fork: string; fresh: string; collapsed?: boolean; depth?: TurnDepthBucket; cacheRead?: number; cacheWrite?: number };
  triage?: { predictedTags: string[]; actualTags: string[] };
  converged?: boolean;
  writerSession?: LlmMessage[];
  forkSession?: LlmMessage[];
  shadowRubric?: ShadowRubricEntry[];
  routedStrategy?: DraftDispatchStrategy;
}
