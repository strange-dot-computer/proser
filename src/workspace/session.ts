import { randomUUID } from "node:crypto";
import { appendFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { LlmMessage } from "../types.js";
import { ensureProserStateDir, getProserStateDir, readTextIfExists } from "./fs.js";

/**
 * Pi-compatible JSONL session entry format so interactive `pi` extensions
 * can attach to `.proser/state/sessions/<name>.jsonl` and use /tree & /fork.
 */
export interface SessionHeaderEntry {
  type: "session";
  version: 1;
  id: string;
  timestamp: string;
  cwd: string;
  docSlug: string;
}

export interface SessionMessageEntry {
  type: "message";
  id: string;
  parentId: string | null;
  timestamp: string;
  message: LlmMessage;
}

export type SessionEntry = SessionHeaderEntry | SessionMessageEntry;

export function getSessionPath(repoRoot: string, sessionName: string): string {
  return path.join(getProserStateDir(repoRoot), "sessions", `${sessionName}.jsonl`);
}

export function getWriterSessionName(docSlug: string): string {
  return `${docSlug}.writer`;
}

export async function resetSession(repoRoot: string, sessionName: string): Promise<void> {
  await rm(getSessionPath(repoRoot, sessionName), { force: true });
}

export async function loadSessionMessages(
  repoRoot: string,
  sessionName: string,
  maxMessages = 24,
): Promise<{ messages: LlmMessage[]; leafId: string | null; sessionId: string | null }> {
  const sessionPath = getSessionPath(repoRoot, sessionName);
  const raw = await readTextIfExists(sessionPath);
  if (!raw) {
    return { messages: [], leafId: null, sessionId: null };
  }

  const messages: LlmMessage[] = [];
  let leafId: string | null = null;
  let sessionId: string | null = null;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as SessionEntry;
      if (entry.type === "session") {
        sessionId = entry.id;
      } else if (entry.type === "message") {
        messages.push(entry.message);
        leafId = entry.id;
      }
    } catch {
      // Ignore malformed trailing lines
    }
  }

  if (messages.length > maxMessages) {
    return { messages: messages.slice(-maxMessages), leafId, sessionId };
  }
  return { messages, leafId, sessionId };
}

export async function appendSessionMessages(
  repoRoot: string,
  sessionName: string,
  newMessages: LlmMessage[],
  parentId: string | null,
): Promise<{ leafId: string | null; sessionId: string }> {
  const sessionPath = getSessionPath(repoRoot, sessionName);
  await ensureProserStateDir(repoRoot);
  await mkdir(path.dirname(sessionPath), { recursive: true });

  const existing = await readTextIfExists(sessionPath);
  const lines: string[] = [];
  let sessionId: string = randomUUID();

  if (!existing) {
    const header: SessionHeaderEntry = {
      type: "session",
      version: 1,
      id: sessionId,
      timestamp: new Date().toISOString(),
      cwd: repoRoot,
      docSlug: sessionName,
    };
    lines.push(JSON.stringify(header));
  } else {
    const firstLine = existing.split("\n")[0]?.trim();
    if (firstLine) {
      try {
        const parsed = JSON.parse(firstLine) as Partial<SessionHeaderEntry>;
        if (parsed.type === "session" && typeof parsed.id === "string") {
          sessionId = parsed.id;
        }
      } catch {
        // Keep generated sessionId
      }
    }
  }

  let currentParent = parentId;
  for (const msg of newMessages) {
    const entry: SessionMessageEntry = {
      type: "message",
      id: randomUUID(),
      parentId: currentParent,
      timestamp: new Date().toISOString(),
      message: msg,
    };
    lines.push(JSON.stringify(entry));
    currentParent = entry.id;
  }

  if (lines.length > 0) {
    await appendFile(sessionPath, `${lines.join("\n")}\n`, "utf8");
  }
  return { leafId: currentParent, sessionId };
}
