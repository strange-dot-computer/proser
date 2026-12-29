import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  DocInventoryEntry,
  PackageMetadata,
  ProseTelemetryReport,
  ScanLintIssue,
  ScanSnapshot,
} from "../types.js";
import { markdownBodyLines, readFrontmatterField, splitFrontmatter } from "../markdown/sections.js";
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
  forbidHeadingTrailingPeriod?: boolean;
  headingKeywords?: string[];
  repeatedOpenerMinRun?: number;
  bannedPatterns?: string[];
  coldOpenJargon?: string[];
  maxParagraphWords?: number;
  include?: string[];
  exclude?: string[];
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
  const seenCounts = new Map<string, number>();
  const anchors: string[] = [];
  const duplicates: { heading: string; line: number }[] = [];
  for (const { text: line, line: lineNum, fenced } of markdownBodyLines(markdown)) {
    if (fenced) continue;
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const heading = match[1].trim();
    const baseSlug = githubAnchorSlug(heading);
    const count = seenCounts.get(baseSlug) ?? 0;
    if (count > 0) {
      duplicates.push({ heading, line: lineNum });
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

interface CompiledPathPattern {
  matches(relPath: string): boolean;
  couldMatchInsideDir(relDir: string): boolean;
}

function normalizeScanPattern(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function globToRegExp(pattern: string): RegExp {
  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith("/**/", i)) {
      regex += "(?:/.*)?/";
      i += 4;
    } else if (pattern.startsWith("/**", i) && i + 3 === pattern.length) {
      regex += "(?:/.*)?";
      i += 3;
    } else if (pattern.startsWith("**/", i)) {
      regex += "(?:.*/)?";
      i += 3;
    } else if (pattern.startsWith("**", i)) {
      regex += ".*";
      i += 2;
    } else if (pattern[i] === "*") {
      regex += "[^/]*";
      i += 1;
    } else if (pattern[i] === "?") {
      regex += "[^/]";
      i += 1;
    } else {
      regex += pattern[i].replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

function compilePathPatterns(patterns: string[] | undefined): CompiledPathPattern[] {
  if (!patterns || patterns.length === 0) return [];
  const compiled: CompiledPathPattern[] = [];

  for (const raw of patterns) {
    const normalized = normalizeScanPattern(raw);
    if (!normalized) continue;

    const hasGlob = /[*?]/.test(normalized);
    if (!hasGlob) {
      compiled.push({
        matches: (relPath) => relPath === normalized || relPath.startsWith(`${normalized}/`),
        couldMatchInsideDir: (relDir) =>
          relDir === normalized ||
          relDir.startsWith(`${normalized}/`) ||
          normalized.startsWith(`${relDir}/`),
      });
      continue;
    }

    const segments = normalized.split("/");
    const firstWildcardIdx = segments.findIndex((seg) => /[*?]/.test(seg));
    const staticPrefix = firstWildcardIdx > 0 ? segments.slice(0, firstWildcardIdx).join("/") : "";
    const regex = globToRegExp(normalized);

    compiled.push({
      matches: (relPath) => regex.test(relPath),
      couldMatchInsideDir: (relDir) => {
        if (!staticPrefix) return true;
        return (
          relDir === staticPrefix ||
          relDir.startsWith(`${staticPrefix}/`) ||
          staticPrefix.startsWith(`${relDir}/`)
        );
      },
    });
  }

  return compiled;
}

async function collectMarkdownFiles(
  repoRoot: string,
  dir: string,
  out: string[],
  includePatterns: CompiledPathPattern[],
  excludePatterns: CompiledPathPattern[],
  options?: { limit?: number; skipDotDirs?: boolean },
): Promise<void> {
  if (options?.limit !== undefined && out.length >= options.limit) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (options?.limit !== undefined && out.length >= options.limit) break;
    const fullPath = path.join(dir, entry.name);
    const relPath = path.relative(repoRoot, fullPath).replace(/\\/g, "/");

    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      if (options?.skipDotDirs && entry.name.startsWith(".")) continue;
      if (excludePatterns.some((p) => p.matches(relPath))) continue;
      if (includePatterns.length > 0 && !includePatterns.some((p) => p.couldMatchInsideDir(relPath))) {
        continue;
      }
      await collectMarkdownFiles(repoRoot, fullPath, out, includePatterns, excludePatterns, options);
    } else if (entry.isFile() && /\.mdx?$/i.test(entry.name)) {
      if (excludePatterns.some((p) => p.matches(relPath))) continue;
      if (includePatterns.length > 0 && !includePatterns.some((p) => p.matches(relPath))) {
        continue;
      }
      out.push(relPath);
    }
  }
}

export async function listMarkdownFiles(
  repoRoot: string,
  options?: {
    startDir?: string;
    include?: string[];
    exclude?: string[];
    limit?: number;
    skipDotDirs?: boolean;
  },
): Promise<string[]> {
  const includePatterns = compilePathPatterns(options?.include);
  const excludePatterns = compilePathPatterns(options?.exclude);
  const out: string[] = [];
  await collectMarkdownFiles(
    repoRoot,
    options?.startDir ?? repoRoot,
    out,
    includePatterns,
    excludePatterns,
    { limit: options?.limit, skipDotDirs: options?.skipDotDirs },
  );
  out.sort();
  return out;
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
  const { duplicates } = extractHeadingAnchors(markdown);
  const checkEmDash = options?.forbidEmDash ?? false;
  const bannedPatterns = compileBannedPatterns(options?.bannedPatterns);

  for (const dup of duplicates) {
    issues.push({
      kind: "duplicate-heading",
      line: dup.line,
      message: `Duplicate heading "${dup.heading}"`,
    });
  }

  const linkRegex = /(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

  issues.push(...repeatedOpenerIssues(markdown, options?.repeatedOpenerMinRun ?? 3));
  for (const { text: line, line: lineNum, fenced } of markdownBodyLines(markdown)) {
    if (fenced) continue;
    const heading = /^ {0,3}#{1,6}\s+(.+?)\s*$/.exec(line)?.[1]?.replace(/\s+#+$/, "");
    if (heading) {
      const visible = heading.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*_~]/g, "");
      if (options?.forbidHeadingTrailingPeriod && visible.endsWith(".") && !visible.endsWith("...")) {
        issues.push({ kind: "heading-trailing-period", line: lineNum, message: "Remove the heading's trailing period." });
      }
      const plain = heading.replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g, " ").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
      for (const keyword of new Set(options?.headingKeywords ?? [])) {
        if (!keyword.trim()) continue;
        const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "iu").test(plain)) {
          issues.push({ kind: "unformatted-keyword-heading", line: lineNum, message: `Format "${keyword}" as inline code in the heading.` });
        }
      }
    }

    if (checkEmDash && line.includes("\u2014")) {
      issues.push({
        kind: "em-dash",
        line: lineNum,
        message: "Contains Unicode U+2014 em dash.",
      });
    }

    for (const bp of bannedPatterns) {
      const match = bp.regex.exec(line);
      if (match) {
        issues.push({
          kind: "banned-pattern",
          line: lineNum,
          message: `Matches banned pattern "${bp.raw}".`,
          detail: bp.raw,
          quote: match[0],
        });
      }
    }

    let match: RegExpExecArray | null;
    linkRegex.lastIndex = 0;
    while ((match = linkRegex.exec(line)) !== null) {
      const href = match[1];
      if (
        href.startsWith("/") ||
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

const WORD_PATTERN = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
const CONTRACTION_PATTERN = /(?:n['’]t|['’](?:m|re|ve|ll|d)|^(?:it|that|there|here|what|who|where|how|he|she|let)['’]s)$/i;
const SENTENCE_SEGMENTER = new Intl.Segmenter("en", { granularity: "sentence" });
const PROSE_PATTERNS = [
  {
    kind: "enumerative-lead-in",
    pattern: /\b(two|three|four|five)\s+(clean|key|core|main|common|unattractive|poor)\s+(parts|ways|options|reasons|steps)\s*:/i,
    message: "The list introduction names a count without describing what the items share.",
  },
  {
    kind: "formal-logic-verb",
    pattern: /\b(has to hold|holds across|follows from|obtains)\b/i,
    message: "Check whether a more concrete verb would fit this passage.",
  },
] as const;

function repeatedOpenerIssues(markdown: string, minimum: number): ScanLintIssue[] {
  if (minimum <= 0) return [];
  const issues: ScanLintIssue[] = [];
  const runs = new Map<string, { word: string; count: number; line: number }>();
  let paragraph = false;
  let opening = false;
  let level = 0;
  const sectionHadProse = new Map<number, boolean>();
  const listIndents = new Set<number>();
  function clearLists() {
    for (const indent of listIndents) runs.delete(`list-${indent}`);
    listIndents.clear();
  }
  function add(key: string, text: string, line: number) {
    const word = text.match(WORD_PATTERN)?.[0]?.toLowerCase();
    if (!word) { runs.delete(key); return; }
    const old = runs.get(key);
    const run = old?.word === word ? { ...old, count: old.count + 1 } : { word, count: 1, line };
    runs.set(key, run);
    if (run.count === minimum && !issues.some(issue => issue.line === run.line)) {
      issues.push({ kind: "repeated-opener", line: run.line, message: `Consecutive prose units open with "${word}".` });
    }
  }
  for (const { text, line, fenced } of markdownBodyLines(markdown)) {
    if (fenced || /^\s*(?:[-*_]\s*){3,}$/.test(text)) {
      runs.delete("paragraph"); paragraph = false; clearLists();
      if (opening) { runs.delete(`section-${level}`); opening = false; }
      continue;
    }
    const heading = /^ {0,3}(#{1,6})\s/.exec(text);
    if (heading) {
      const nextLevel = heading[1].length;
      for (const depth of sectionHadProse.keys()) if (depth > nextLevel) { sectionHadProse.delete(depth); runs.delete(`section-${depth}`); }
      if (sectionHadProse.get(nextLevel) === false) runs.delete(`section-${nextLevel}`);
      level = nextLevel; sectionHadProse.set(level, false); opening = true; paragraph = false;
      runs.delete("paragraph"); clearLists(); continue;
    }
    if (!text.trim()) { paragraph = false; continue; }
    const list = /^(\s*)(?:[-+*]|\d+[.)])\s+(.+)/.exec(text);
    if (list) {
      const indent = list[1].length;
      for (const deeper of listIndents) {
        if (deeper > indent) {
          listIndents.delete(deeper);
          runs.delete(`list-${deeper}`);
        }
      }
      listIndents.add(indent);
      add(`list-${indent}`, list[2], line);
      runs.delete("paragraph"); paragraph = true;
      if (opening) { opening = false; runs.delete(`section-${level}`); } continue;
    }
    if (paragraph) continue;
    if (listIndents.size && /^\s+\S/.test(text)) continue;
    clearLists();
    add("paragraph", text, line);
    if (opening) { add(`section-${level}`, text, line); sectionHadProse.set(level, true); opening = false; }
    paragraph = true;
  }
  return issues;
}

export function analyzeProse(markdown: string, options?: StaticScanOptions): ProseTelemetryReport {
  const paragraphs: Array<{ line: number; text: string; beforeFence: boolean }> = [];
  let firstFenceSeen = false;
  let current: (typeof paragraphs)[number] | undefined;

  for (const { text, line, fenced } of markdownBodyLines(markdown)) {
    firstFenceSeen ||= fenced;
    if (fenced || !text.trim() || /^ {0,3}(?:#{1,6}\s|(?:[-*_]\s*){3,}$)/.test(text.trimEnd())) {
      current = undefined;
      continue;
    }
    const listMarker = /^\s*(?:[-+*]|\d+[.)])\s+/;
    const prose = text.trim().replace(listMarker, "");
    if (!current || listMarker.test(text)) {
      current = { line, text: prose, beforeFence: !firstFenceSeen };
      paragraphs.push(current);
    } else {
      current.text += "\n" + prose;
    }
  }

  const advisoryFlags: ProseTelemetryReport["advisoryFlags"] = [];
  function flag(kind: (typeof advisoryFlags)[number]["kind"], line: number, text: string, message: string) {
    advisoryFlags.push({ kind, line, excerpt: text.replace(/\s+/g, " ").trim().slice(0, 180), message });
  }

  function flagJargon(text: string, line: number) {
    const lower = text.toLowerCase();
    for (const rawTerm of new Set(options?.coldOpenJargon)) {
      const term = rawTerm.trim();
      if (!term) continue;
      const escaped = term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "u");
      const match = pattern.exec(lower);
      if (!match) continue;
      const matchLine = line + text.slice(0, match.index).split("\n").length - 1;
      flag("cold-open-jargon", matchLine, text, `Check whether readers know "${term}" at this point.`);
    }
  }

  const { frontmatter } = splitFrontmatter(markdown);
  const description = readFrontmatterField(frontmatter, "description");
  if (description) {
    const { value, line } = description;
    const hasFiniteVerb = /\b(?:am|is|are|was|were|has|have|had|does|did|can|could|will|would|should|must|may|might|works|happens|means|matters)\b/i.test(value)
      || /\b(?:it|they|we|you)\s+[a-z]+(?:s|ed)\b/i.test(value);
    if (/^(?:what|where|how|why)\b/i.test(value) && !value.includes("?") && !hasFiniteVerb) {
      flag("verbless-wh-description", line, value, "Use a complete sentence or a direct question for the description.");
    }
    flagJargon(value, line);
  }
  const opening = paragraphs[0];
  if (opening?.beforeFence) flagJargon(opening.text, opening.line);

  const paragraphWordCounts: number[] = [];
  const sentenceWordCounts: number[] = [];
  const openers = new Map<string, { opener: string; lines: number[] }>();
  let wordCount = 0;
  let contractionCount = 0;
  let maxParagraphWords = 0;

  for (const { text, line } of paragraphs) {
    const prose = text.replace(/!?\[([^\]]*)\]\([^\n)]*\)/g, "$1");
    const words = prose.match(WORD_PATTERN) ?? [];
    if (!words.length) continue;

    wordCount += words.length;
    paragraphWordCounts.push(words.length);
    maxParagraphWords = Math.max(maxParagraphWords, words.length);
    contractionCount += words.filter((word) => CONTRACTION_PATTERN.test(word)).length;
    for (const { segment } of SENTENCE_SEGMENTER.segment(prose)) {
      const count = segment.match(WORD_PATTERN)?.length ?? 0;
      if (count) sentenceWordCounts.push(count);
    }

    for (const length of [1, 2]) {
      if (words.length < length) continue;
      const opener = words.slice(0, length).join(" ");
      const key = opener.toLowerCase();
      const existing = openers.get(key);
      if (existing) existing.lines.push(line);
      else openers.set(key, { opener, lines: [line] });
    }
    if (words.length > (options?.maxParagraphWords ?? 85)) {
      flag("dense-paragraph", line, text, `Paragraph contains ${words.length} words.`);
    }
    for (const { kind, pattern, message } of PROSE_PATTERNS) {
      const match = pattern.exec(text);
      if (match) {
        flag(kind, line + text.slice(0, match.index).split("\n").length - 1, text, message);
      }
    }
  }

  const sentenceCount = sentenceWordCounts.length;
  const mean = sentenceCount ? wordCount / sentenceCount : 0;
  const variance = sentenceCount
    ? sentenceWordCounts.reduce((sum, count) => sum + (count - mean) ** 2, 0) / sentenceCount
    : 0;
  return {
    wordCount,
    paragraphWordCounts,
    maxParagraphWords,
    sentenceLengthStdDev: Math.sqrt(variance),
    contractionRatio: wordCount ? contractionCount / wordCount : 0,
    repeatedOpeners: [...openers.values()]
      .filter(({ lines }) => lines.length >= 3)
      .map(({ opener, lines }) => ({ opener, count: lines.length, lines })),
    advisoryFlags,
  };
}

export async function runStaticScan(
  repoRoot: string,
  targetPath: string,
  options?: StaticScanOptions,
  draft?: string,
): Promise<ScanSnapshot> {
  const [{ gitHead, gitDirty }, packageMeta] = await Promise.all([
    readGitInfo(repoRoot),
    readPackageMetadata(repoRoot),
  ]);

  const includePatterns = compilePathPatterns(options?.include);
  const excludePatterns = compilePathPatterns(options?.exclude);

  const mdPaths: string[] = [];
  await collectMarkdownFiles(repoRoot, repoRoot, mdPaths, includePatterns, excludePatterns);
  mdPaths.sort();

  const markdownDocs: DocInventoryEntry[] = [];
  const docInventoryMap = new Map<string, Set<string>>();

  for (const relPath of mdPaths) {
    const content = await readFile(path.join(repoRoot, relPath), "utf8");
    const { anchors } = extractHeadingAnchors(content);
    markdownDocs.push({ path: relPath, anchors });
    docInventoryMap.set(relPath, new Set(anchors.map((a) => a.toLowerCase())));
  }

  const normalizedTarget = targetPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const targetContent = draft ?? (normalizedTarget
    ? await readTextIfExists(path.join(repoRoot, normalizedTarget))
    : null);
  if (targetContent !== null && (draft !== undefined || !docInventoryMap.has(normalizedTarget))) {
    const { anchors } = extractHeadingAnchors(targetContent);
    docInventoryMap.set(normalizedTarget, new Set(anchors.map((a) => a.toLowerCase())));
  }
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
    ...(targetContent !== null ? { proseTelemetry: analyzeProse(targetContent, options) } : {}),
  };
}
