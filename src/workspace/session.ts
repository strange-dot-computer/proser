import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { LlmMessage } from "../types.js";
import { getProserDir } from "./config.js";
import { readTextIfExists } from "./fs.js";

/**
 * Pi-compatible JSONL session entry format so interactive `pi` extensions
 * in v0.2 can attach to `.proser/sessions/<doc-slug>.jsonl` and use /tree & /fork.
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

export function getSessionPath(repoRoot: string, docSlug: string): string {
  return path.join(getProserDir(repoRoot), "sessions", `${docSlug}.jsonl`);
}

export async function loadSessionMessages(
  repoRoot: string,
  docSlug: string,
  maxMessages = 24,
): Promise<{ messages: LlmMessage[]; leafId: string | null }> {
  const sessionPath = getSessionPath(repoRoot, docSlug);
  const raw = await readTextIfExists(sessionPath);
  if (!raw) {
    return { messages: [], leafId: null };
  }

  const messages: LlmMessage[] = [];
  let leafId: string | null = null;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as SessionEntry;
      if (entry.type === "message") {
        messages.push(entry.message);
        leafId = entry.id;
      }
    } catch {
      // Ignore malformed trailing lines
    }
  }

  if (messages.length > maxMessages) {
    return { messages: messages.slice(-maxMessages), leafId };
  }
  return { messages, leafId };
}

export async function appendSessionMessages(
  repoRoot: string,
  docSlug: string,
  newMessages: LlmMessage[],
  parentId: string | null,
): Promise<string | null> {
  const sessionPath = getSessionPath(repoRoot, docSlug);
  await mkdir(path.dirname(sessionPath), { recursive: true });

  const existing = await readTextIfExists(sessionPath);
  const lines: string[] = [];
  if (!existing) {
    const header: SessionHeaderEntry = {
      type: "session",
      version: 1,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      cwd: repoRoot,
      docSlug,
    };
    lines.push(JSON.stringify(header));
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
  return currentParent;
}
