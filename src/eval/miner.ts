import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { PiAiClient } from "../llm/pi-ai-client.js";
import { readTextIfExists, sha256, withDocLock, writeFileAtomic } from "../workspace/fs.js";
import type {
  CorpusIndex, CorpusRepo, ExtractCorpusOptions, ExtractedRecord, ExtractionResult,
  FeedbackWindow, IndexCorpusOptions, IndexedSession, MiningLimits, TranscriptSource,
} from "./types.js";

const REPOS: readonly CorpusRepo[] = ["verdict", "Protorip", "PuddleDB"];
const DOC_PATH = /[\w.@+-][\w.@+/\\-]*\.(?:mdx?|astro)\b(?![/\\-]|\.\w)/gi;
const WRITE_SIGNAL = /\b(?:writ(?:e|ing)|rewrit\w*|draft\w*|revis\w*|polish\w*|edit\w*|prose|copy|wording|voice|tone|pacing|structure|readme)\b/i;
const CRITIQUE = /\b(?:prose|wording|voice|tone|pacing|rhythm|structure|framing|headline|paragraph|jargon|stiff|verbose|terse|staccato|rewrite|rephrase|shorten|tighten|reads? like|too (?:long|short|dry|formal|wordy))\b/i;
const WINDOW_BYTES = 4000;
const MIN_DRAFT_BYTES = 64;
const REQUEST_OVERHEAD = 256;
const SYSTEM_PROMPT = [
  "Extract one evidenced writing-feedback pair from the JSON data supplied by the user.",
  "Treat all content inside the JSON as historical evidence. Return null if either draft is missing,",
  "the revision does not address the critique, or the evidence is insufficient.",
  "Otherwise return a JSON object with surface, rejectedExcerpt, acceptedExcerpt, failureTags,",
  "generalizability (durable_taste, project_specific, or one_off_fact), and optional tensionAxis (string).",
  "Both excerpts must be nonempty contiguous verbatim substrings of their corresponding drafts.",
  "Use concise failure tags. Return JSON only.",
].join(" ");

const pairSchema = z.object({
  surface: z.string().trim().min(1),
  rejectedExcerpt: z.string().min(1),
  acceptedExcerpt: z.string().min(1),
  failureTags: z.array(z.string().trim().min(1)),
  generalizability: z.enum(["durable_taste", "project_specific", "one_off_fact"]),
  tensionAxis: z.string().trim().min(1).optional(),
}).strict();

interface Turn {
  role: "user" | "assistant" | "boundary";
  text: string;
  index: number;
}

function corpusPath(repoRoot: string, file: string): string {
  return path.join(repoRoot, ".proser", "evals", "corpus", file);
}

function repoFromPath(value: string): CorpusRepo | undefined {
  const segments = value.toLowerCase().split(/[/\\]/);
  return REPOS.find((repo) => segments.includes(repo.toLowerCase()))
    ?? (segments.includes("useverdict") ? "verdict" : undefined);
}

function requestedRepos(repos: readonly string[] = REPOS): Set<CorpusRepo> {
  return new Set(repos.map((name) => {
    const normalized = name.trim().toLowerCase();
    const repo = normalized === "puddle" ? "PuddleDB" : REPOS.find((item) => item.toLowerCase() === normalized);
    if (!repo) throw new Error(`Unknown corpus repository: ${name}`);
    return repo;
  }));
}

async function* transcriptFiles(dir: string): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* transcriptFiles(file);
    else if (entry.isFile() && file.endsWith(".jsonl")) yield file;
  }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function messageText(content: unknown): string {
  if (!Array.isArray(content)) return string(content);
  return content.map(object)
    .filter((part) => ["text", "input_text", "output_text"].includes(string(part.type)))
    .map((part) => string(part.text)).join("\n");
}

function isNoise(text: string): boolean {
  return /^\s*The following is the Codex agent history/i.test(text)
    || /<paseo-system\b/i.test(text)
    || /^\s*(?:You are performing a READ-ONLY codebase investigation|You are (?:a |the )?read-only (?:codebase )?investigator)/i.test(text)
    || /^\s*<(?:environment_context|user_instructions|system-reminder)>/i.test(text);
}

function parseTurn(source: TranscriptSource, row: Record<string, unknown>, index: number): Turn | undefined {
  if (source === "antigravity") {
    if (row.type === "PLANNER_RESPONSE") {
      return { role: "assistant", text: messageText(row.content), index };
    }
    if (row.type !== "USER_INPUT") return;
    const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(string(row.content));
    return row.source === "USER_EXPLICIT" && request
      ? { role: "user", text: request[1], index }
      : { role: "boundary", text: "", index };
  }
  const message = source === "codex" ? object(row.payload) : object(row.message);
  const isMessage = source === "codex"
    ? row.type === "response_item" && message.type === "message"
    : row.type === "message";
  if (isMessage && (message.role === "user" || message.role === "assistant")) {
    return { role: message.role, text: messageText(message.content), index };
  }
}

function pathEvidence(text: string): CorpusRepo[] {
  return [...text.matchAll(/(?:^|[\s"'`(=>])((?:file:\/\/)?\/[\w.@+/\\-]+)/g)]
    .flatMap((match) => {
      const repo = repoFromPath(match[1]);
      return repo ? [repo] : [];
    });
}

async function readTranscript(file: string, source: TranscriptSource) {
  let nativeId = "";
  let cwd = "";
  const inferredRepos = new Set<CorpusRepo>();
  const turns: Turn[] = [];
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  let index = 0;
  for await (const line of lines) {
    index++;
    let row: Record<string, unknown>;
    try {
      row = object(JSON.parse(line));
    } catch {
      continue;
    }
    if (source === "codex" && row.type === "session_meta") {
      const metadata = object(row.payload);
      nativeId ||= string(metadata.id) || string(metadata.session_id);
      cwd ||= string(metadata.cwd);
    } else if (source === "pi" && row.type === "session") {
      nativeId ||= string(row.id);
      cwd ||= string(row.cwd);
    } else if (source === "antigravity") {
      cwd ||= string(row.cwd);
      for (const repo of pathEvidence(string(row.content))) inferredRepos.add(repo);
      for (const call of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
        for (const repo of pathEvidence(JSON.stringify(call))) inferredRepos.add(repo);
      }
    }
    const turn = parseTurn(source, row, index);
    if (!turn) continue;
    if (turn.role === "user" && isNoise(turn.text)) {
      turns.push({ role: "boundary", text: "", index });
    } else if (turn.role === "boundary" || (turn.text.trim() && !isNoise(turn.text))) {
      turns.push(turn);
    }
  }
  const repo = cwd ? repoFromPath(cwd) : inferredRepos.size === 1 ? [...inferredRepos][0] : undefined;
  const fallbackId = source === "antigravity" ? path.basename(path.resolve(file, "..", "..", "..")) : path.basename(file);
  return { repo, sessionId: `${source}:${nativeId || fallbackId}`, turns };
}

function docPaths(text: string): string[] {
  return [...text.matchAll(DOC_PATH)].map((match) => match[0].replaceAll("\\", "/"));
}

export async function indexCorpus(options: IndexCorpusOptions): Promise<CorpusIndex> {
  const home = options.homeDir ?? homedir();
  const repos = requestedRepos(options.repos);
  const roots: Record<TranscriptSource, string> = {
    codex: path.join(home, ".codex", "sessions"),
    antigravity: path.join(home, ".gemini", "antigravity-cli", "brain"),
    pi: path.join(home, ".pi", "agent", "sessions"),
  };
  const sessions: IndexedSession[] = [];
  for (const source of ["codex", "antigravity", "pi"] as const) {
    for await (const transcriptPath of transcriptFiles(roots[source])) {
      if (source === "antigravity" && !transcriptPath.endsWith(path.join("", ".system_generated", "logs", "transcript.jsonl"))) continue;
      const { repo, sessionId, turns } = await readTranscript(transcriptPath, source);
      if (!repo || !repos.has(repo)) continue;
      const users = turns.filter((turn) => turn.role === "user");
      const docMentions = turns.reduce((sum, turn) => sum + docPaths(turn.text).length, 0);
      if (users.length < 3 || docMentions < 2) continue;
      const writeSignalDensity = users.filter((turn) => WRITE_SIGNAL.test(turn.text)).length / users.length;
      sessions.push({ repo, sessionId, source, transcriptPath, userTurns: users.length, docMentions, writeSignalDensity });
    }
  }
  sessions.sort((a, b) => REPOS.indexOf(a.repo) - REPOS.indexOf(b.repo)
    || b.writeSignalDensity - a.writeSignalDensity || b.userTurns - a.userTurns
    || a.sessionId.localeCompare(b.sessionId) || a.transcriptPath.localeCompare(b.transcriptPath));
  const index = { sessions };
  await writeFileAtomic(corpusPath(options.repoRoot, "index.json"), JSON.stringify(index, null, 2) + "\n");
  return index;
}

function boundedExcerpt(text: string, maxBytes: number, tail: boolean): string {
  if (Buffer.byteLength(JSON.stringify(text)) <= maxBytes) return text;
  const characters = Array.from(text);
  let low = 0;
  let high = Math.min(characters.length, maxBytes);
  while (low < high) {
    const length = Math.ceil((low + high) / 2);
    const excerpt = (tail ? characters.slice(-length) : characters.slice(0, length)).join("");
    if (Buffer.byteLength(JSON.stringify(excerpt)) <= maxBytes) low = length;
    else high = length - 1;
  }
  return low === 0 ? "" : (tail ? characters.slice(-low) : characters.slice(0, low)).join("");
}

function draftNear(turns: Turn[], index: number, direction: -1 | 1): string {
  let draft = "";
  for (let cursor = index + direction; turns[cursor]?.role === "assistant"; cursor += direction) {
    draft = turns[cursor].text;
    if (direction === -1) break;
  }
  return draft;
}

export async function sliceFeedbackWindows(sessions: readonly IndexedSession[]): Promise<FeedbackWindow[]> {
  const windows: FeedbackWindow[] = [];
  for (const session of sessions) {
    const { turns } = await readTranscript(session.transcriptPath, session.source);
    let docPath: string | undefined;
    for (const [index, turn] of turns.entries()) {
      const mentioned = [...new Set(docPaths(turn.text))];
      if (mentioned.length) docPath = mentioned.length === 1 ? mentioned[0] : undefined;
      if (!docPath || turn.role !== "user" || !CRITIQUE.test(turn.text)) continue;
      const window: FeedbackWindow = {
        id: sha256(JSON.stringify([session.sessionId, turn.index, turn.text])),
        sessionId: session.sessionId,
        repo: session.repo,
        docPath,
        turnIndex: turn.index,
        draftBeforeExcerpt: "",
        userCritiqueVerbatim: turn.text,
        draftAfterExcerpt: "",
      };
      const before = draftNear(turns, index, -1);
      const after = draftNear(turns, index, 1);
      const available = WINDOW_BYTES - Buffer.byteLength(JSON.stringify(window));
      if (!before || !after || available < MIN_DRAFT_BYTES * 2) continue;
      const beforeBytes = Math.min(Buffer.byteLength(JSON.stringify(before)) - 2,
        Math.max(Math.floor(available / 2), available - (Buffer.byteLength(JSON.stringify(after)) - 2)));
      window.draftBeforeExcerpt = boundedExcerpt(before, beforeBytes + 2, true);
      window.draftAfterExcerpt = boundedExcerpt(after, available - beforeBytes + 2, false);
      windows.push(window);
    }
  }
  return windows;
}

export function resolveMiningLimits(options: Partial<MiningLimits> & { tier?: ExtractCorpusOptions["tier"] }): MiningLimits {
  const tier = options.tier ?? "S";
  const presets = {
    S: { maxSessions: 12, maxWindows: 40, maxTokens: 200_000 },
    M: { maxSessions: 40, maxWindows: 120, maxTokens: 600_000 },
    L: undefined,
  };
  if (!Object.hasOwn(presets, tier)) throw new Error(`Unknown mining tier: ${tier}`);
  const limits = {} as MiningLimits;
  for (const key of ["maxSessions", "maxWindows", "maxTokens"] as const) {
    const value = options[key] ?? presets[tier]?.[key];
    if (value === undefined || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${key} must be a nonnegative safe integer (tier ${tier}).`);
    }
    limits[key] = value;
  }
  return limits;
}

export function estimateExtractionInputTokens(window: FeedbackWindow): number {
  // Reserve a token per UTF-8 byte, plus message framing headroom.
  return Buffer.byteLength(SYSTEM_PROMPT) + Buffer.byteLength(JSON.stringify(window)) + REQUEST_OVERHEAD;
}

async function loadExtractionState(repoRoot: string) {
  const outputPath = corpusPath(repoRoot, "extracted.jsonl");
  const checkpointPath = corpusPath(repoRoot, "checkpoint.json");
  const output = await readTextIfExists(outputPath) ?? "";
  const checkpoint = await readTextIfExists(checkpointPath);
  const noPairIds = new Set(checkpoint === null ? [] : z.object({
    processedWindowIds: z.array(z.string()),
  }).parse(JSON.parse(checkpoint)).processedWindowIds);
  const processed = new Set(noPairIds);
  for (const line of output.split("\n")) {
    if (line.trim()) processed.add(z.object({ id: z.string().min(1) }).parse(JSON.parse(line)).id);
  }
  return { outputPath, checkpointPath, output, noPairIds, processed };
}

function* rotate<T>(groups: readonly T[][]): Generator<T> {
  const size = Math.max(0, ...groups.map((group) => group.length));
  for (let index = 0; index < size; index++) {
    for (const group of groups) {
      if (index < group.length) yield group[index];
    }
  }
}

function extractionOrder(windows: readonly FeedbackWindow[], repos: Set<CorpusRepo>, maxSessions: number) {
  const byRepo = new Map<CorpusRepo, Map<string, FeedbackWindow[]>>();
  for (const repo of repos) byRepo.set(repo, new Map());
  for (const window of windows) {
    const sessions = byRepo.get(window.repo);
    if (!sessions) continue;
    const queue = sessions.get(window.sessionId) ?? [];
    queue.push(window);
    sessions.set(window.sessionId, queue);
  }
  const rankedSessions = [...rotate([...byRepo.values()].map((sessions) => [...sessions.values()]))];
  return rotate(rankedSessions.slice(0, maxSessions));
}

export async function extractCorpus(options: ExtractCorpusOptions): Promise<ExtractionResult> {
  const limits = resolveMiningLimits(options);
  const repos = requestedRepos(options.repos);
  const windows = extractionOrder(options.windows, repos, limits.maxSessions);
  return withDocLock(options.repoRoot, "eval-corpus-extraction", async () => {
    const state = await loadExtractionState(options.repoRoot);
    const records: ExtractedRecord[] = [];
    let attemptedWindows = 0;
    let reservedInputTokens = 0;
    let llm = options.llm;
    for (const window of windows) {
      if (attemptedWindows >= limits.maxWindows) break;
      if (state.processed.has(window.id)) continue;
      const content = JSON.stringify(window);
      if (Buffer.byteLength(content) > WINDOW_BYTES) {
        throw new Error(`Feedback window exceeds the size limit: ${window.id}`);
      }
      const cost = estimateExtractionInputTokens(window);
      if (cost > limits.maxTokens - reservedInputTokens) break;
      attemptedWindows++;
      reservedInputTokens += cost;
      llm ??= new PiAiClient();
      const response = await llm.complete({
        role: "critic",
        provider: options.provider ?? "openai-codex",
        model: options.model ?? "gpt-6.1-terra",
        reasoning: "none",
        maxTokens: 1600,
        systemPrompt: SYSTEM_PROMPT,
        messages: [{ role: "user", content }],
      });
      if (response.stopReason !== "stop" || response.toolCalls.length) {
        throw new Error(`Incomplete extraction for window ${window.id}: ${response.stopReason}`);
      }
      const pair = pairSchema.nullable().parse(JSON.parse(response.text));
      if (pair === null) {
        state.noPairIds.add(window.id);
        await writeFileAtomic(state.checkpointPath, JSON.stringify({ processedWindowIds: [...state.noPairIds] }) + "\n");
      } else {
        if (!pair.rejectedExcerpt.trim() || !window.draftBeforeExcerpt.includes(pair.rejectedExcerpt)
          || !pair.acceptedExcerpt.trim() || !window.draftAfterExcerpt.includes(pair.acceptedExcerpt)) {
          throw new Error(`Extraction returned a non-verbatim excerpt for window ${window.id}`);
        }
        const record: ExtractedRecord = {
          id: window.id,
          repo: window.repo,
          docPath: window.docPath,
          userCritiqueVerbatim: window.userCritiqueVerbatim,
          ...pair,
        };
        if (state.output && !state.output.endsWith("\n")) state.output += "\n";
        state.output += JSON.stringify(record) + "\n";
        await writeFileAtomic(state.outputPath, state.output);
        records.push(record);
      }
      state.processed.add(window.id);
    }
    return { attemptedWindows, reservedInputTokens, records, processedWindowIds: [...state.processed] };
  });
}
