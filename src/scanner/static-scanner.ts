import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  DocInventoryEntry,
  PackageMetadata,
  ScanLintIssue,
  ScanSnapshot,
} from "../types.js";
import { fileExists, readTextIfExists } from "../workspace/fs.js";

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set([
  ".git",
  ".proser",
  ".claude",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
]);

export interface StaticScanOptions {
  forbidEmDash?: boolean;
  bannedPatterns?: string[];
}

export function githubAnchorSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

export function extractHeadingAnchors(markdown: string): {
  anchors: string[];
  duplicates: { heading: string; line: number }[];
} {
  const lines = markdown.split("\n");
  const seenCounts = new Map<string, number>();
  const anchors: string[] = [];
  const duplicates: { heading: string; line: number }[] = [];

  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```|^~~~/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const heading = match[1].trim();
    const baseSlug = githubAnchorSlug(heading);
    const count = seenCounts.get(baseSlug) ?? 0;
    if (count > 0) {
      duplicates.push({ heading, line: i + 1 });
      anchors.push(`${baseSlug}-${count}`);
    } else {
      anchors.push(baseSlug);
    }
    seenCounts.set(baseSlug, count + 1);
  }

  return { anchors, duplicates };
}

function compileBannedPatterns(patterns: string[] | undefined): Array<{ raw: string; regex: RegExp }> {
  if (!patterns || patterns.length === 0) return [];
  const compiled: Array<{ raw: string; regex: RegExp }> = [];
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const regexLiteral = /^\/(.+)\/([a-z]*)$/.exec(trimmed);
    if (regexLiteral) {
      try {
        compiled.push({
          raw: trimmed,
          regex: new RegExp(regexLiteral[1], regexLiteral[2].replace(/g/g, "")),
        });
        continue;
      } catch {
        // Fall through to literal substring match
      }
    }
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    compiled.push({
      raw: trimmed,
      regex: new RegExp(escaped, "i"),
    });
  }
  return compiled;
}

async function collectMarkdownFiles(
  repoRoot: string,
  dir: string,
  out: string[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      await collectMarkdownFiles(repoRoot, path.join(dir, entry.name), out);
    } else if (entry.isFile() && /\.mdx?$/i.test(entry.name)) {
      out.push(path.relative(repoRoot, path.join(dir, entry.name)).replace(/\\/g, "/"));
    }
  }
}

async function readGitInfo(
  repoRoot: string,
): Promise<{ gitHead: string | null; gitDirty: boolean }> {
  try {
    const { stdout: headOut } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
    });
    const { stdout: statusOut } = await execFileAsync(
      "git",
      ["status", "--porcelain"],
      { cwd: repoRoot },
    );
    return {
      gitHead: headOut.trim() || null,
      gitDirty: statusOut.trim().length > 0,
    };
  } catch {
    return { gitHead: null, gitDirty: false };
  }
}

async function readPackageMetadata(repoRoot: string): Promise<PackageMetadata | null> {
  const raw = await readTextIfExists(path.join(repoRoot, "package.json"));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      name: typeof parsed.name === "string" ? parsed.name : undefined,
      description: typeof parsed.description === "string" ? parsed.description : undefined,
      bin:
        typeof parsed.bin === "string" ||
        (parsed.bin && typeof parsed.bin === "object")
          ? (parsed.bin as string | Record<string, string>)
          : undefined,
      exports: parsed.exports,
      engines:
        parsed.engines && typeof parsed.engines === "object"
          ? (parsed.engines as Record<string, string>)
          : undefined,
    };
  } catch {
    return null;
  }
}

async function lintTargetMarkdown(
  repoRoot: string,
  targetPath: string,
  markdown: string,
  docInventoryMap: Map<string, Set<string>>,
  options?: StaticScanOptions,
): Promise<ScanLintIssue[]> {
  const issues: ScanLintIssue[] = [];
  const lines = markdown.split("\n");
  const { duplicates } = extractHeadingAnchors(markdown);
  const checkEmDash = options?.forbidEmDash ?? true;
  const bannedPatterns = compileBannedPatterns(options?.bannedPatterns);

  for (const dup of duplicates) {
    issues.push({
      kind: "duplicate-heading",
      line: dup.line,
      message: `Duplicate heading "${dup.heading}"`,
    });
  }

  let inFence = false;
  const linkRegex = /(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    if (/^```|^~~~/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    if (checkEmDash && line.includes("\u2014")) {
      issues.push({
        kind: "em-dash",
        line: lineNum,
        message: "Contains Unicode U+2014 em dash.",
      });
    }

    for (const bp of bannedPatterns) {
      if (bp.regex.test(line)) {
        issues.push({
          kind: "banned-pattern",
          line: lineNum,
          message: `Matches banned pattern "${bp.raw}".`,
          detail: bp.raw,
        });
      }
    }

    let match: RegExpExecArray | null;
    linkRegex.lastIndex = 0;
    while ((match = linkRegex.exec(line)) !== null) {
      const href = match[1];
      if (
        href.startsWith("http://") ||
        href.startsWith("https://") ||
        href.startsWith("mailto:") ||
        href.startsWith("tel:")
      ) {
        continue;
      }

      const [rawFilePart, anchorPart] = href.split("#");
      const targetDir = path.dirname(path.resolve(repoRoot, targetPath));
      const resolvedFile = rawFilePart
        ? path.resolve(targetDir, rawFilePart)
        : path.resolve(repoRoot, targetPath);
      const relResolved = path.relative(repoRoot, resolvedFile).replace(/\\/g, "/");

      const exists = await fileExists(resolvedFile);
      if (!exists) {
        issues.push({
          kind: "broken-link",
          line: lineNum,
          message: `Broken relative link "${href}" (resolved to ${relResolved}).`,
          detail: href,
        });
        continue;
      }

      if (anchorPart) {
        const anchors = docInventoryMap.get(relResolved);
        if (anchors && !anchors.has(anchorPart.toLowerCase())) {
          issues.push({
            kind: "broken-link",
            line: lineNum,
            message: `Broken anchor "#${anchorPart}" in link "${href}".`,
            detail: href,
          });
        }
      }
    }
  }

  return issues;
}

export async function runStaticScan(
  repoRoot: string,
  targetPath: string,
  options?: StaticScanOptions,
): Promise<ScanSnapshot> {
  const [{ gitHead, gitDirty }, packageMeta] = await Promise.all([
    readGitInfo(repoRoot),
    readPackageMetadata(repoRoot),
  ]);

  const mdPaths: string[] = [];
  await collectMarkdownFiles(repoRoot, repoRoot, mdPaths);
  mdPaths.sort();

  const markdownDocs: DocInventoryEntry[] = [];
  const docInventoryMap = new Map<string, Set<string>>();

  for (const relPath of mdPaths) {
    const content = await readFile(path.join(repoRoot, relPath), "utf8");
    const { anchors } = extractHeadingAnchors(content);
    markdownDocs.push({ path: relPath, anchors });
    docInventoryMap.set(relPath, new Set(anchors.map((a) => a.toLowerCase())));
  }

  const normalizedTarget = targetPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const targetContent = await readTextIfExists(path.join(repoRoot, normalizedTarget));
  const lintIssues =
    targetContent !== null
      ? await lintTargetMarkdown(
          repoRoot,
          normalizedTarget,
          targetContent,
          docInventoryMap,
          options,
        )
      : [];

  return {
    scannedAt: new Date().toISOString(),
    gitHead,
    gitDirty,
    packageMeta,
    markdownDocs,
    targetPath: normalizedTarget,
    targetExists: targetContent !== null,
    lintIssues,
  };
}
