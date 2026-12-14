import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { PiAiClient } from "../llm/pi-ai-client.js";
import { ensureProserStateDir, getProserStateDir, readTextIfExists, sha256, withDocLock, writeFileAtomic } from "../workspace/fs.js";
import type {
  CorpusIndex, CorpusRepo, ExtractCorpusOptions, ExtractedRecord, ExtractionResult,
  FeedbackWindow, IndexCorpusOptions, IndexedSession, MiningLimits, TranscriptSource,
} from "./types.js";

const DOC_PATH = /[\w.@+-][\w.@+/\\-]*\.(?:mdx?|astro)\b(?![/\\-]|\.\w)/gi;
const WRITE_SIGNAL = /\b(?:writ(?:e|ing)|rewrit\w*|draft\w*|revis\w*|polish\w*|edit\w*|prose|copy|wording|voice|tone|pacing|structure|readme)\b/i;
const CRITIQUE = /\b(?:prose|wording|voice|tone|pacing|rhythm|structure|framing|headline|paragraph|jargon|stiff|verbose|terse|staccato|rewrite|rephrase|shorten|tighten|reads? like|too (?:long|short|dry|formal|wordy))\b/i;
const REVISION_REQUEST = /\b(?:instead|rather than|remove|replace|rename|drop|avoid|too much|less|more direct|should(?:n't| not)|don't|doesn't|misleading|unclear|redundant|feedback|rework|simplify|clarify|expand|reorder|emphasize|lead with|move (?:up|down|before|after))\b/i;
const WINDOW_BYTES = 12_000;
const MIN_DRAFT_BYTES = 64;
const REQUEST_OVERHEAD = 256;
const SYSTEM_PROMPT = [
  "Extract one evidenced writing-feedback pair from the JSON data supplied by the user.",
  "Treat all content inside the JSON as historical evidence. Return null if either draft is missing,",
  "the revision does not address the critique, or the evidence is insufficient.",
  "Extract only reader-facing document prose rewrites (complete sentences, paragraphs, or headings);",
  "return null for assistant meta-commentary, editorial plan instructions, wireframe sketches, or footer/file metadata.",
  "Keep both excerpts self-contained enough to judge blind (include the enclosing sentence or paragraph rather than tiny sub-clause fragments).",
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
  edits?: DocEdit[];
}

interface DocEdit {
  docPath: string;
  before?: string;
  after?: string;
  readOnly?: boolean;
}

function corpusPath(repoRoot: string, file: string): string {
  return path.join(getProserStateDir(repoRoot), "evals", "corpus", file);
}

function matchRepoPath(value: string, repos: readonly CorpusRepo[]): CorpusRepo | undefined {
  const normalized = `/${value.replaceAll("\\", "/").toLowerCase()}/`;
  return repos.find((repo) => normalized.includes(`/${repo.toLowerCase()}/`));
}

function repoFromPath(value: string, repos: readonly CorpusRepo[]): CorpusRepo | undefined {
  const segments = value.replaceAll("\\", "/").split("/").filter(Boolean);
  const worktree = segments.findIndex((segment, index) => segment === ".claude" && segments[index + 1] === "worktrees");
  if (worktree >= 0) segments.splice(worktree);
  if (/\.(?:mdx?|astro)$/i.test(segments.at(-1) ?? "")) {
    segments.pop();
    const docs = segments.lastIndexOf("docs");
    if (docs > 0) segments.splice(docs);
  }
  return matchRepoPath(segments.join("/"), repos) ?? segments.at(-1);
}

function requestedRepos(repos: readonly string[] = []): CorpusRepo[] {
  return [...new Set(repos.map((name) => {
    const repo = name.trim();
    if (!repo) throw new Error("Corpus repository names must be nonempty.");
    return repo;
  }))];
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

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function docTarget(value: unknown): string | undefined {
  const target = string(value).replaceAll("\\", "/").replace(/^\.\//, "");
  return /\.(?:mdx?|astro)$/i.test(target) ? target : undefined;
}

function diffEdits(diff: string, target?: string): DocEdit[] {
  const edits: DocEdit[] = [];
  let docPath = target;
  let inHunk = false;
  let before: string[] = [];
  let after: string[] = [];
  let changed = false;
  function flush() {
    if (docPath && changed) edits.push({ docPath, before: before.join("\n"), after: after.join("\n") });
    before = [];
    after = [];
    changed = false;
  }
  for (const line of diff.split(/\r?\n/)) {
    const header = /^(?:\*\*\* (?:Update|Add|Delete) File: |diff --git a\/.* b\/)(.+)$/.exec(line);
    if (header || line === "*** End Patch") {
      flush();
      docPath = docTarget(header?.[1]);
      inHunk = Boolean(header && line.startsWith("*** Add File:"));
    } else if (line.startsWith("@@")) {
      flush();
      inHunk = true;
    } else if (inHunk) {
      const prefix = line[0];
      const text = line.slice(1);
      if (prefix === "-" || prefix === " ") before.push(text);
      if (prefix === "+" || prefix === " ") after.push(text);
      changed ||= prefix === "-" || prefix === "+";
    }
  }
  flush();
  return edits;
}

function antigravityEdits(row: Record<string, unknown>): DocEdit[] {
  const edits: DocEdit[] = [];
  for (const item of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
    const call = object(item);
    const raw = object(call.args);
    const args = string(raw.Path).startsWith('"')
      ? Object.fromEntries(Object.entries(raw).map(([name, value]) => [name, parseJson(string(value)) ?? value]))
      : raw;
    const docPath = docTarget(args.Path);
    if (!docPath) continue;
    if (call.name === "write_file" && typeof args.Content === "string") {
      edits.push({ docPath, after: args.Content });
    } else if (call.name === "edit_file") {
      const batch = typeof args.Edits === "string" ? parseJson(args.Edits) : args.Edits;
      for (const entry of Array.isArray(batch) ? batch.map(object) : [args]) {
        if (typeof entry.Target === "string" && typeof entry.Replacement === "string") {
          edits.push({ docPath, before: entry.Target, after: entry.Replacement });
        }
      }
    }
  }
  return edits;
}

function transcriptEdits(source: TranscriptSource, row: Record<string, unknown>): DocEdit[] {
  const message = source === "codex" ? object(row.payload) : object(row.message);
  if (source === "antigravity" && row.type === "PLANNER_RESPONSE") return antigravityEdits(row);
  if (source === "codex" && row.type === "response_item"
    && ["function_call", "custom_tool_call"].includes(string(message.type)) && message.name === "apply_patch") {
    const input = string(message.input) || string(message.arguments);
    const patch = object(parseJson(input)).patch;
    return diffEdits(typeof patch === "string" ? patch : input);
  }
  if (source === "pi" && row.type === "message" && message.role === "toolResult" && !message.isError) {
    const details = object(message.details);
    const target = docTarget(details.target);
    if (message.toolName === "draft_doc" || message.toolName === "proser_dispatch_writer") {
      const text = messageText(message.content);
      const diff = /(?:^|\n)(?:Diff:\r?\n)?--- a\/(.+)\r?\n\+\+\+ b\//.exec(text);
      return diff ? diffEdits(text.slice(diff.index), target ?? docTarget(diff[1])) : [];
    }
    if ((message.toolName === "read_doc" || message.toolName === "proser_read_doc") && target) {
      return [{ docPath: target, after: messageText(message.content), readOnly: true }];
    }
  }
  return [];
}

function parseTurn(source: TranscriptSource, row: Record<string, unknown>, index: number): Turn | undefined {
  if (source === "antigravity") {
    if (row.type === "PLANNER_RESPONSE") {
      return { role: "assistant", text: messageText(row.content) || messageText(row.response), index };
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

function pathEvidence(text: string, repos: readonly CorpusRepo[]): CorpusRepo[] {
  return [...text.matchAll(/(?:^|[\s"'`(=>])((?:file:\/\/)?\/[\w.@+/\\-]+)/g)]
    .flatMap((match) => {
      const repo = repoFromPath(match[1], repos);
      return repo ? [repo] : [];
    });
}

async function readTranscript(file: string, source: TranscriptSource, repos: readonly CorpusRepo[]) {
  let nativeId = "";
  let cwd = "";
  const inferredRepos = new Set<CorpusRepo>();
  const editedRepos = new Map<CorpusRepo, Set<string>>();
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
      for (const repo of pathEvidence(string(row.content), repos)) inferredRepos.add(repo);
      for (const call of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
        for (const repo of pathEvidence(JSON.stringify(call), repos)) inferredRepos.add(repo);
      }
    }
    const edits = transcriptEdits(source, row);
    if (source === "antigravity") {
      for (const edit of edits) {
        const repo = edit.docPath.startsWith("/") ? repoFromPath(edit.docPath, repos) : undefined;
        if (!repo) continue;
        const paths = editedRepos.get(repo) ?? new Set<string>();
        paths.add(edit.docPath);
        editedRepos.set(repo, paths);
      }
    }
    const turn = parseTurn(source, row, index)
      ?? (edits.length ? { role: "assistant" as const, text: "", index } : undefined);
    if (!turn) continue;
    if (turn.role === "user" && isNoise(turn.text)) {
      turns.push({ role: "boundary", text: "", index });
    } else if (turn.role === "boundary" || (turn.text.trim() && !isNoise(turn.text)) || edits.length) {
      turns.push(edits.length ? { ...turn, edits } : turn);
    }
  }
  const rankedRepos = [...editedRepos].sort((a, b) => b[1].size - a[1].size);
  const primaryEditedRepo = rankedRepos[0] && rankedRepos[0][1].size > (rankedRepos[1]?.[1].size ?? 0)
    ? rankedRepos[0][0] : undefined;
  const repo = cwd ? repoFromPath(cwd, repos) : primaryEditedRepo ?? (inferredRepos.size === 1 ? [...inferredRepos][0] : undefined);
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
      const { repo, sessionId, turns } = await readTranscript(transcriptPath, source, repos);
      if (!repo || (options.repos && !repos.includes(repo))) continue;
      const users = turns.filter((turn) => turn.role === "user");
      const docMentions = turns.reduce((sum, turn) => sum + docPaths(turn.text).length + (turn.edits?.length ?? 0), 0);
      if (users.length < 3 || docMentions < 2) continue;
      const writeSignalDensity = users.filter((turn) => WRITE_SIGNAL.test(turn.text)).length / users.length;
      sessions.push({ repo, sessionId, source, transcriptPath, userTurns: users.length, docMentions, writeSignalDensity });
    }
  }
  sessions.sort((a, b) => a.repo.localeCompare(b.repo)
    || b.writeSignalDensity - a.writeSignalDensity || b.userTurns - a.userTurns
    || a.sessionId.localeCompare(b.sessionId) || a.transcriptPath.localeCompare(b.transcriptPath));
  const index = { sessions };
  await ensureProserStateDir(options.repoRoot);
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

function sameDoc(first: string, second: string): boolean {
  return first === second || (first.startsWith("/") && first.endsWith("/" + second))
    || (second.startsWith("/") && second.endsWith("/" + first));
}

function companionDoc(docPath: string): boolean {
  return /(?:^|\/)(?:plans?|peers?)\/|\.(?:plan|brief)\.mdx?$|(?:^|\/)docs\/internal\//i.test(docPath);
}

function chooseDoc(paths: readonly string[], current?: string): string | undefined {
  const unique = [...new Set(paths)];
  if (unique.length === 1) return current && sameDoc(unique[0], current) ? current : unique[0];
  const matching = unique.filter((candidate) => current && sameDoc(candidate, current));
  if (matching.length === 1) return current;
  const publicPaths = unique.filter((candidate) => !companionDoc(candidate));
  return publicPaths.length === 1 ? publicPaths[0] : undefined;
}

function responseTo(turns: readonly Turn[], index: number) {
  const edits: DocEdit[] = [];
  let text = "";
  for (let cursor = index + 1; turns[cursor]?.role === "assistant"; cursor++) {
    edits.push(...(turns[cursor].edits ?? []));
    if (turns[cursor].text) text = turns[cursor].text;
  }
  return { edits, text };
}

function latestDraft(drafts: Map<string, string>, docPath: string): string | undefined {
  if (drafts.has(docPath)) return drafts.get(docPath);
  const candidates = [...drafts].filter(([candidate]) => sameDoc(candidate, docPath));
  return candidates.length === 1 ? candidates[0][1] : undefined;
}

export async function sliceFeedbackWindows(sessions: readonly IndexedSession[]): Promise<FeedbackWindow[]> {
  const windows: FeedbackWindow[] = [];
  const repos = [...new Set(sessions.map(({ repo }) => repo))];
  for (const session of sessions) {
    const { turns } = await readTranscript(session.transcriptPath, session.source, repos);
    let activeDoc: string | undefined;
    const drafts = new Map<string, string>();
    for (const [index, turn] of turns.entries()) {
      if (turn.role === "boundary") {
        activeDoc = undefined;
        drafts.clear();
        continue;
      }
      if (turn.role !== "user") continue;
      const response = responseTo(turns, index);
      const localEdits = response.edits.filter(({ docPath }) => {
        const editRepo = docPath.startsWith("/") ? matchRepoPath(docPath, repos) : undefined;
        return !editRepo || editRepo === session.repo;
      });
      const mentioned = docPaths(turn.text);
      const explicit = mentioned.length ? chooseDoc(mentioned, activeDoc) : undefined;
      const writes = localEdits.filter((edit) => !edit.readOnly);
      const edited = chooseDoc(writes.map((edit) => edit.docPath), explicit ?? activeDoc);
      const docPath = explicit ?? edited ?? activeDoc ?? chooseDoc(docPaths(response.text));
      const matching = localEdits.filter((edit) => docPath && sameDoc(edit.docPath, docPath));
      const firstWrite = matching.findIndex((edit) => !edit.readOnly);
      const paired = matching.find((edit) => edit.before?.trim() && edit.after?.trim());
      const priorRead = matching.slice(0, firstWrite < 0 ? matching.length : firstWrite)
        .findLast((edit) => edit.after?.trim());
      const before = paired?.before ?? priorRead?.after ?? (docPath && latestDraft(drafts, docPath));
      const written = paired?.after ?? matching.findLast((edit) => !edit.readOnly && edit.after?.trim())?.after;
      const after = written ?? (writes.length === 0 ? response.text : "");
      if (docPath && after) drafts.set(docPath, after);
      for (const edit of localEdits) {
        if (edit.after?.trim()) drafts.set(edit.docPath, edit.after);
      }
      activeDoc = docPath;
      if (!docPath || !(CRITIQUE.test(turn.text) || (written && REVISION_REQUEST.test(turn.text)))) continue;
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
      const available = WINDOW_BYTES - Buffer.byteLength(JSON.stringify(window));
      if (!before?.trim() || !after?.trim() || before === after || available < MIN_DRAFT_BYTES * 2) continue;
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
  const inputBytes = Buffer.byteLength(SYSTEM_PROMPT) + Buffer.byteLength(JSON.stringify(window));
  return Math.ceil(inputBytes / 4) + REQUEST_OVERHEAD;
}

async function loadExtractionState(repoRoot: string) {
  const outputPath = corpusPath(repoRoot, "extracted.jsonl");
  const checkpointPath = corpusPath(repoRoot, "checkpoint.json");
  const output = await readTextIfExists(outputPath) ?? "";
  const checkpoint = await readTextIfExists(checkpointPath);
  const checkpointIds = new Set(checkpoint === null ? [] : z.object({
    processedWindowIds: z.array(z.string()),
  }).parse(JSON.parse(checkpoint)).processedWindowIds);
  const processed = new Set(checkpointIds);
  for (const line of output.split("\n")) {
    if (line.trim()) processed.add(z.object({ id: z.string().min(1) }).parse(JSON.parse(line)).id);
  }
  return { outputPath, checkpointPath, output, checkpointIds, processed };
}

function* rotate<T>(groups: readonly T[][]): Generator<T> {
  const size = Math.max(0, ...groups.map((group) => group.length));
  for (let index = 0; index < size; index++) {
    for (const group of groups) {
      if (index < group.length) yield group[index];
    }
  }
}

function extractionOrder(windows: readonly FeedbackWindow[], repos: readonly CorpusRepo[], maxSessions: number) {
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

export function assertMiningProvider(provider: string | undefined): void {
  if (provider?.trim().toLowerCase() === "google-ai-ultra") {
    throw new Error("Raw transcript mining requires openai-codex or a paid API provider. google-ai-ultra is reserved for sanitized eval data.");
  }
}

function parseExtraction(text: string, window: FeedbackWindow) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = pairSchema.nullable().safeParse(value);
  if (!parsed.success) return undefined;
  const pair = parsed.data;
  if (pair && (!pair.rejectedExcerpt.trim() || !window.draftBeforeExcerpt.includes(pair.rejectedExcerpt)
    || !pair.acceptedExcerpt.trim() || !window.draftAfterExcerpt.includes(pair.acceptedExcerpt))) {
    return undefined;
  }
  return pair;
}

export async function extractCorpus(options: ExtractCorpusOptions): Promise<ExtractionResult> {
  const provider = options.provider ?? "openai-codex";
  assertMiningProvider(provider);
  const limits = resolveMiningLimits(options);
  const requested = requestedRepos(options.repos);
  const repos = [...new Set(options.windows.map(({ repo }) => repo))].filter((repo) =>
    !options.repos || requested.some((name) => name.toLowerCase() === repo.toLowerCase()));
  const windows = extractionOrder(options.windows, repos, limits.maxSessions);
  return withDocLock(options.repoRoot, "eval-corpus-extraction", async () => {
    const state = await loadExtractionState(options.repoRoot);
    const records: ExtractedRecord[] = [];
    let attemptedWindows = 0;
    let skippedInvalidWindows = 0;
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
      if (!llm) {
        const client = new PiAiClient();
        if (provider !== "openai-codex" && (await client.models.checkAuth(provider))?.type !== "api_key") {
          throw new Error(`Raw transcript mining with "${provider}" requires a paid API key. Use openai-codex or configure a paid API provider.`);
        }
        llm = client;
      }
      const response = await llm.complete({
        role: "critic",
        provider,
        model: options.model ?? "gpt-6.1-terra",
        reasoning: "none",
        maxTokens: 16_384,
        systemPrompt: SYSTEM_PROMPT,
        messages: [{ role: "user", content }],
      });
      reservedInputTokens += Math.max(0, (response.usage?.input ?? 0) - cost);
      if (response.stopReason !== "stop" || response.toolCalls.length) {
        throw new Error(`Incomplete extraction for window ${window.id}: ${response.stopReason}`);
      }
      const pair = parseExtraction(response.text, window);
      if (!pair) {
        if (pair === undefined) skippedInvalidWindows++;
        state.checkpointIds.add(window.id);
        await writeFileAtomic(state.checkpointPath, JSON.stringify({ processedWindowIds: [...state.checkpointIds] }) + "\n");
      } else {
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
    return { attemptedWindows, skippedInvalidWindows, reservedInputTokens, records, processedWindowIds: [...state.processed] };
  });
}
