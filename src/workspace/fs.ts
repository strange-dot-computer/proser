import { readFileSync, renameSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function getProserStateDir(repoRoot: string): string {
  return path.join(repoRoot, ".proser", "state");
}

export async function ensureProserStateDir(repoRoot: string): Promise<string> {
  const stateDir = getProserStateDir(repoRoot);
  await mkdir(stateDir, { recursive: true });
  try {
    await writeFile(path.join(stateDir, ".gitignore"), "*\n", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return stateDir;
}

export function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export async function writeFileAtomic(
  filePath: string,
  content: string,
  mode?: number,
  expectedHash?: string,
): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
  );
  await writeFile(tmpPath, content, { encoding: "utf8", mode });
  try {
    if (expectedHash === undefined) {
      await rename(tmpPath, filePath);
    } else {
      // Check after staging, immediately before replacing the destination.
      if (sha256(readFileSync(filePath, "utf8")) !== expectedHash) {
        throw new Error("Document changed on disk during review. Fixer write skipped.");
      }
      renameSync(tmpPath, filePath);
    }
  } catch (error) {
    await rm(tmpPath, { force: true });
    throw error;
  }
}

export class DocLockError extends Error {
  readonly docSlug: string;
  readonly lockPath: string;

  constructor(docSlug: string, lockPath: string) {
    super(`Proser lock already held for document "${docSlug}" (${lockPath})`);
    this.name = "DocLockError";
    this.docSlug = docSlug;
    this.lockPath = lockPath;
  }
}

export async function withDocLock<T>(
  repoRoot: string,
  docSlug: string,
  fn: () => Promise<T>,
  waitMs = 0,
): Promise<T> {
  const lockDir = path.join(await ensureProserStateDir(repoRoot), "locks");
  return withFileLock(path.join(lockDir, `${docSlug}.lock`), docSlug, fn, waitMs);
}

export async function withFileLock<T>(
  lockPath: string,
  docSlug: string,
  fn: () => Promise<T>,
  waitMs = 0,
): Promise<T> {
  const lockDir = path.dirname(lockPath);
  await mkdir(lockDir, { recursive: true });

  const deadline = Date.now() + waitMs;
  let handle;
  while (true) {
    try {
      handle = await open(lockPath, "wx");
      break;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      if (Date.now() >= deadline) throw new DocLockError(docSlug, lockPath);
      await delay(20);
    }
  }

  try {
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString(), docSlug }), "utf8");
    } finally {
      await handle.close();
    }
    return await fn();
  } finally {
    await rm(lockPath, { force: true });
  }
}

export function createSimpleDiff(
  before: string,
  after: string,
  label: string,
): string {
  if (before === after) {
    return "";
  }
  const beforeLines = before === "" ? [] : before.split("\n");
  const afterLines = after === "" ? [] : after.split("\n");

  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] ===
      afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
  const added = afterLines.slice(prefix, afterLines.length - suffix);
  const contextStart = Math.max(0, prefix - 2);
  const contextBefore = beforeLines.slice(contextStart, prefix);
  const contextAfter = afterLines.slice(
    afterLines.length - suffix,
    Math.min(afterLines.length, afterLines.length - suffix + 2),
  );

  const header = [
    `--- a/${label}`,
    `+++ b/${label}`,
    `@@ -${contextStart + 1},${contextBefore.length + removed.length + contextAfter.length} +${contextStart + 1},${contextBefore.length + added.length + contextAfter.length} @@`,
  ];

  const body = [
    ...contextBefore.map((l) => ` ${l}`),
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    ...contextAfter.map((l) => ` ${l}`),
  ];

  return [...header, ...body].join("\n");
}
