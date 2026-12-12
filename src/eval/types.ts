import type { LlmClient, ModelOverrideOptions } from "../types.js";

export type CorpusRepo = "verdict" | "Protorip" | "PuddleDB";
export type TranscriptSource = "codex" | "antigravity" | "pi";
export type MiningTier = "S" | "M" | "L";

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
  reservedInputTokens: number;
  records: ExtractedRecord[];
  processedWindowIds: string[];
}
