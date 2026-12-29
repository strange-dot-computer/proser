import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { parsePatch } from "diff";
import { markdownBodyLines, splitFrontmatter } from "../markdown/sections.js";
import { documentBaselineSlug, isForbiddenDocPath, resolveRepoPath, resolveRoleConfig, resolveTasteGuide } from "../workspace/config.js";
import { extractExemplarPairs, queueExemplars } from "../workspace/exemplars.js";
import { sha256, withDocLock, withFileLock, writeFileAtomic } from "../workspace/fs.js";
import { getStatePath, loadState, saveScanSnapshot, saveState } from "../workspace/state.js";
import { getWriterSnapshotPath } from "../workspace/shadow-rubric.js";
import { runLintPipelineWithScan } from "./lint-pipeline.js";
import type { ScanSnapshot } from "../types.js";
import { extractJsonBlock } from "./prompts.js";

type ReviewParams = Parameters<typeof runLintPipelineWithScan>[0] & {
  slug: string;
  patch?: string;
  userPrompt?: string;
};

interface Finding {
  rule: string;
  quote: string;
  detail: string;
  suggestion?: string;
  line?: number;
  start?: number;
  codeComment?: boolean;
}

export async function saveDocumentBaseline(repoRoot: string, slug: string, target: string, markdown: string, scan: ScanSnapshot) {
  await withFileLock(getStatePath(repoRoot) + ".lock", "workspace state", async () => {
    const state = await loadState(repoRoot);
    slug = documentBaselineSlug(slug, target, state.docs);
    await saveScanSnapshot(repoRoot, slug, scan);
    await writeFileAtomic(getWriterSnapshotPath(repoRoot, slug), markdown);
    state.docs[slug] = {
      ...state.docs[slug],
      target,
      lastCompiledHash: sha256(markdown),
      lastCompiledAt: new Date().toISOString(),
      lastScan: scan,
      lastReviewFlags: [...new Set(scan.lintIssues.map(issue => "lint:" + issue.kind))],
    };
    await saveState(repoRoot, state);
  }, 10_000);
}

function changedLines(patch: string | undefined, markdown: string): Set<number> | undefined {
  if (!patch) return;
  try {
    const files = parsePatch(patch);
    if (files.length !== 1 || !files[0].hunks.length) return;
    const lines = markdown.split(/\r?\n/);
    const changed = new Set<number>();
    let removed = 0;
    let added = 0;
    for (const hunk of files[0].hunks) {
      let line = hunk.newStart;
      for (const item of hunk.lines) {
        if (item.startsWith("+")) {
          if (lines[line - 1] !== item.slice(1)) return;
          changed.add(line++);
          added++;
        } else if (item.startsWith("-")) {
          changed.add(Math.min(Math.max(line, 1), lines.length));
          removed++;
        } else if (item.startsWith(" ")) {
          if (lines[line - 1] !== item.slice(1)) return;
          line++;
        }
      }
    }
    if (Math.max(added, removed) > markdown.trimEnd().split(/\r?\n/).length / 2) return;
    return changed;
  } catch {
    return undefined;
  }
}

function locations(markdown: string, quote: string) {
  if (!quote.trim()) return [];
  const found: { start: number; end: number; line: number; lastLine: number }[] = [];
  for (let start = markdown.indexOf(quote); start >= 0; start = markdown.indexOf(quote, start + 1)) {
    const end = start + quote.length;
    const line = markdown.slice(0, start).split("\n").length;
    found.push({ start, end, line, lastLine: line + quote.split("\n").length - 1 });
  }
  return found;
}

function inScope(start: number, end: number, scope?: Set<number>) {
  return !scope || Array.from({ length: end - start + 1 }, (_, index) => start + index).some(line => scope.has(line));
}

function scopedReviewDraft(markdown: string, scope?: Set<number>): string | undefined {
  if (!scope) return;
  const lines = markdown.split(/\r?\n/);
  const included = new Set(scope);
  for (const line of scope) {
    let before = line - 1;
    let after = line + 1;
    while (before > 0 && lines[before - 1]?.trim()) included.add(before--);
    while (after <= lines.length && lines[after - 1]?.trim()) included.add(after++);
  }
  return lines.map((line, index) => included.has(index + 1) ? line : "").join("\n");
}

function headingLines(markdown: string) {
  const body = [...markdownBodyLines(markdown)];
  return body.filter(({ text, fenced }, index) => {
    if (fenced) return false;
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(text)) return true;
    const underline = (line: string) => /^ {0,3}(?:=+|-+)[ \t]*\r?$/.test(line);
    return (text.trim() && !body[index + 1]?.fenced && underline(body[index + 1]?.text ?? "")) ||
      (index > 0 && !body[index - 1].fenced && body[index - 1].text.trim() && underline(text));
  });
}

function overlaps(a: { start: number; end: number }, b: { start: number; end: number }) {
  return a.start < b.end && a.end > b.start;
}

function dictatedSpans(markdown: string, prompt: string) {
  const quoted = [...prompt.matchAll(/`+([^`\n]+)`+|"([^"\n]+)"|“([^”\n]+)”|‘([^’\n]+)’|(?<!\w)'([^'\n]+)'(?!\w)/g)]
    .map(match => match.slice(1).find(Boolean)!)
    .filter(text => /[\p{L}\p{N}]/u.test(text));
  const spans = quoted.flatMap(quote => locations(markdown, quote));
  const words = [...prompt.matchAll(/[\p{L}\p{N}]+/gu)];
  for (let index = 1; index < words.length; index++) {
    const first = words[index - 1];
    const second = words[index];
    const phrase = prompt.slice(first.index, second.index + second[0].length);
    if (/\r?\n[ \t]*\r?\n/.test(phrase)) continue;
    for (const match of locations(markdown, phrase)) {
      if (/[\p{L}\p{N}]/u.test(markdown[match.start - 1] ?? "") ||
          /[\p{L}\p{N}]/u.test(markdown[match.end] ?? "")) continue;
      // Include punctuation between matching words, never punctuation in isolation.
      spans.push(match);
    }
  }
  return spans;
}

function findingLocations(markdown: string, finding: Finding) {
  return locations(markdown, finding.quote).filter(match =>
    (finding.line === undefined || match.line === finding.line) &&
    (finding.start === undefined || match.start === finding.start));
}

const commentMarkers: Record<string, string> = {
  python: "#", py: "#",
  javascript: "//", js: "//", typescript: "//", ts: "//",
  c: "//", cpp: "//", csharp: "//", java: "//", go: "//", rust: "//",
};

function standaloneCodeComments(body: ReturnType<typeof headingLines>) {
  const prefixes = new Map<number, string>();
  let marker: string | undefined;
  let prefix: string | undefined;
  let uncertain = false;
  for (const { text, line, fenced } of body) {
    if (!fenced) continue;
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (!marker && fence) {
      marker = fence[1];
      const language = fence[2].trim().split(/\s+/)[0].toLowerCase();
      prefix = Object.hasOwn(commentMarkers, language) ? commentMarkers[language] : undefined;
      uncertain = false;
    } else if (marker && fence && fence[1][0] === marker[0] &&
        fence[1].length >= marker.length && !fence[2].trim()) {
      marker = undefined;
    } else if (prefix && !uncertain) {
      const trimmed = text.trimStart();
      if (trimmed.startsWith(prefix) && /^[ \t]/.test(trimmed.slice(prefix.length))) {
        prefixes.set(line, text.slice(0, text.length - trimmed.length + prefix.length));
        uncertain = /\\\s*$/.test(text);
      } else if (/["'`]|\/\*|\\\s*$/.test(text)) {
        // A string, block comment, or continuation can change the next line's meaning.
        uncertain = true;
      }
    }
  }
  return prefixes;
}

function preservesProtectedMarkdown(before: string, after: string, commentEdits: Array<{
  line: number; quote: string; replacement: string;
}>) {
  const expected = [...markdownBodyLines(before)].filter(line => line.fenced).map(({ text, line }) => {
    for (const edit of commentEdits.filter(edit => edit.line === line)) text = text.replace(edit.quote, edit.replacement);
    return text;
  });
  const actual = [...markdownBodyLines(after)].filter(line => line.fenced).map(line => line.text);
  return splitFrontmatter(before).frontmatter === splitFrontmatter(after).frontmatter &&
    JSON.stringify(expected) === JSON.stringify(actual);
}

const FIXABLE_STATIC_RULES = new Set([
  "em-dash", "heading-trailing-period", "unformatted-keyword-heading", "banned-pattern", "repeated-opener",
]);

function tierOneKeys(markdown: string, scan: ScanSnapshot) {
  const lines = markdown.split(/\r?\n/);
  return scan.lintIssues.map(issue => JSON.stringify([issue.kind, issue.message, issue.kind === "em-dash" ? "\u2014" : issue.quote ?? lines[issue.line - 1]]));
}

function introducesTierOne(before: string, previous: ScanSnapshot, after: string, next: ScanSnapshot) {
  const existing = tierOneKeys(before, previous);
  return tierOneKeys(after, next).some(key => {
    const index = existing.indexOf(key);
    if (index < 0) return true;
    existing.splice(index, 1);
    return false;
  });
}

export async function reviewAndFixDocument(params: ReviewParams) {
  const { repoRoot, config, slug, docConfig, userPrompt } = params;
  const relative = await resolveRepoPath(repoRoot, docConfig.target);
  if (isForbiddenDocPath(relative) || relative.startsWith(".proser/") || !/\.mdx?$/i.test(relative)) {
    throw new Error("Review and fix requires a repository Markdown document.");
  }
  const file = path.join(repoRoot, relative);
  return withDocLock(repoRoot, slug, async () => {
    let markdown = await readFile(file, "utf8");
    let scope = changedLines(params.patch, markdown);
    const warnings = new Set<string>();
    const fixed: (Finding & { replacement: string })[] = [];
    const scan = async (draft: string, lines?: Set<number>) => {
      const reviewDraft = scopedReviewDraft(draft, lines);
      const result = await runLintPipelineWithScan({ ...params, draft, reviewDraft, explicitRulesOnly: true });
      result.lint.warnings.forEach(warning => warnings.add(warning));
      return result;
    };

    const classify = (result: Awaited<ReturnType<typeof scan>>, draft: string, lines?: Set<number>) => {
      const textLines = draft.split(/\r?\n/);
      const dictated = dictatedSpans(draft, userPrompt ?? "");
      const blocking: Finding[] = [];
      const advisory: Finding[] = [];
      for (const issue of result.scan.lintIssues) {
        if (!inScope(issue.line, issue.line, lines)) continue;
        const text = textLines[issue.line - 1] ?? "";
        const quote = issue.kind === "em-dash" ? "\u2014" : issue.quote || text;
        const finding = { rule: issue.kind, quote, detail: issue.message, line: issue.line };
        const matches = findingLocations(draft, finding);
        if (!matches.length) blocking.push(finding);
        for (const match of matches) {
          (dictated.some(span => overlaps(match, span)) ? advisory : blocking)
            .push({ ...finding, start: match.start });
        }
      }
      for (const finding of result.lint.findings) {
        const matches = locations(draft, finding.quote).filter(match => inScope(match.line, match.lastLine, lines));
        if (lines && !matches.length) continue;
        const protectedText = matches.some(match => dictated.some(span => overlaps(match, span)));
        (finding.severity === "blocking" && !protectedText ? blocking : advisory)
          .push({ ...finding, rule: finding.rule ?? "REVIEW.md" });
      }
      return { blocking, advisory };
    };

    const passLimit = Math.min(2, Math.max(0, Math.trunc(config.review?.maxAutoFixPasses ?? 1)));
    let result = await scan(markdown, scope);
    let findings = classify(result, markdown, scope);
    for (let pass = 0; config.review?.autoFix !== false && pass < passLimit && findings.blocking.length; pass++) {
      const beforeFixHash = sha256(markdown);
      try {
        const body = [...markdownBodyLines(markdown)];
        const fenced = new Map(body.filter(line => line.fenced).map(line => [line.line, line.text]));
        const commentsByLine = standaloneCodeComments(body);
        const headings = headingLines(markdown);
        const protectedSpans = [
          ...dictatedSpans(markdown, userPrompt ?? ""),
          ...findings.advisory.flatMap(finding => findingLocations(markdown, finding)),
        ];
        const targets = findings.blocking.flatMap(finding => {
          if (finding.line && !FIXABLE_STATIC_RULES.has(finding.rule)) return [];
          const matches = findingLocations(markdown, finding).filter(match => inScope(match.line, match.lastLine, scope));
          if (!finding.line && matches.length !== 1) return [];
          return matches.flatMap(match => {
            if (protectedSpans.some(span => match.start < span.end && match.end > span.start)) return [];
            if (/\r?\n[ \t]*\r?\n/.test(finding.quote)) return [];
            if (match.line < (body[0]?.line ?? 1)) return [];
            const heading = headings.find(({ line }) => line >= match.line && line <= match.lastLine);
            if (heading && (match.line !== match.lastLine ||
                !(finding.line === heading.line || finding.quote === heading.text.trimEnd() || finding.quote === heading.text.replace(/^ {0,3}#{1,6} +/, "").trimEnd()))) return [];
            const insideFence = Array.from({ length: match.lastLine - match.line + 1 }, (_, i) => match.line + i)
              .some(line => fenced.has(line));
            if (insideFence) {
              const text = fenced.get(match.line) ?? "";
              const prefix = commentsByLine.get(match.line);
              const column = match.start - (markdown.lastIndexOf("\n", match.start - 1) + 1);
              if (!finding.codeComment || !prefix || match.line !== match.lastLine || column < prefix.length ||
                  text.indexOf(finding.quote) !== column || text.indexOf(finding.quote, column + 1) !== -1 ||
                  /\*\//.test(finding.quote)) return [];
            }
            return [{ finding, insideFence, ...match }];
          });
        });
        if (!targets.length) break;
        const deterministic = targets.flatMap((target, index) => {
          const { rule, quote } = target.finding;
          if (rule === "em-dash") return [{ index, replacement: "," }];
          if (rule === "heading-trailing-period" && /\.$/.test(quote)) return [{ index, replacement: quote.slice(0, -1) }];
          return [];
        });
        let proposed: { index: number; replacement: string }[] = deterministic;
        if (deterministic.length < targets.length) {
          try {
            const response = await params.llm.complete({
              role: "critic",
              ...resolveRoleConfig(config, "critic"),
              systemPrompt: "Fix the supplied blocking issues with minimal exact replacements. Preserve facts, structure and code. Return JSON {edits:[{index:number,replacement:string}]}. Use only supplied target indexes. Leave any target you cannot safely fix untouched.",
              messages: [{ role: "user", content: JSON.stringify({
                context: scopedReviewDraft(markdown, scope) ?? markdown,
                taste: await resolveTasteGuide(repoRoot, config),
                targets: targets.flatMap(({ finding }, index) => deterministic.some(edit => edit.index === index) ? [] : [{ index, ...finding }]),
              }) }],
            });
            if (response.stopReason !== "stop") throw new Error(response.stopReason);
            const parsed = extractJsonBlock<{ edits: typeof proposed }>(response.text);
            if (!Array.isArray(parsed.edits)) throw new Error("Invalid replacement response.");
            proposed = [...deterministic, ...parsed.edits.filter(edit => !deterministic.some(item => item.index === edit?.index))];
          } catch (error) {
            warnings.add("Fixer unavailable: " + String(error));
          }
        }

        const edits = proposed.map(edit => {
          if (!edit || !Number.isInteger(edit.index) || typeof edit.replacement !== "string" || !edit.replacement.trim() || !targets[edit.index]) {
            throw new Error("Invalid fixer replacement.");
          }
          return { ...targets[edit.index], replacement: edit.replacement };
        }).filter(edit => edit.replacement !== edit.finding.quote).sort((a, b) => b.start - a.start);
        if (!edits.length) break;
        let candidate = markdown;
        let nextScope = scope && new Set(scope);
        let boundary = markdown.length;
        for (const edit of edits) {
          if (edit.end > boundary) throw new Error("Overlapping fixer replacements.");
          boundary = edit.start;
          candidate = candidate.slice(0, edit.start) + edit.replacement + candidate.slice(edit.end);
          const lineDelta = edit.replacement.split("\n").length - edit.finding.quote.split("\n").length;
          if (nextScope) {
            nextScope = new Set([...nextScope].filter(line => line < edit.line || line > edit.lastLine)
              .map(line => line > edit.lastLine ? line + lineDelta : line));
            for (let line = edit.line; line <= edit.lastLine + lineDelta; line++) nextScope.add(line);
          }
        }
        const comments = edits.filter(edit => edit.insideFence)
          .map(edit => ({ line: edit.line, quote: edit.finding.quote, replacement: edit.replacement }));
        const afterHeadings = headingLines(candidate);
        if (comments.some(edit => /[\r\n]|\*\/|\\\s*$/.test(edit.replacement)) ||
            !splitFrontmatter(candidate).body.trim() || !preservesProtectedMarkdown(markdown, candidate, comments) ||
            headings.length !== afterHeadings.length || headings.some(({ text, line }, index) => {
              const changed = edits.some(edit => edit.line === line && edit.lastLine === line);
              return changed
                ? /^ *#+/.exec(text)?.[0].trim() !== /^ *#+/.exec(afterHeadings[index].text)?.[0].trim()
                : text !== afterHeadings[index].text;
            })) {
          throw new Error("Fixer changed protected Markdown or removed all prose.");
        }
        const verified = await scan(candidate, nextScope);
        const remaining = classify(verified, candidate, nextScope);
        let delta = 0;
        const editedSpans = [...edits].reverse().map(edit => {
          const start = edit.start + delta;
          delta += edit.replacement.length - (edit.end - edit.start);
          return { start, end: start + edit.replacement.length };
        });
        const editedBlocking = remaining.blocking.some(finding => {
          const matches = findingLocations(candidate, finding);
          if (matches.some(match => editedSpans.some(span => overlaps(match, span)))) return true;
          return !matches.length && (edits.some(edit => edit.finding.rule === finding.rule && edit.finding.quote === finding.quote) ||
            !findings.blocking.some(previous => previous.rule === finding.rule && previous.quote === finding.quote));
        });
        if (introducesTierOne(markdown, result.scan, candidate, verified.scan) || editedBlocking ||
            (edits.some(edit => !edit.finding.line) &&
              verified.lint.warnings.some(warning => !warning.startsWith("Review rule compilation")))) {
          throw new Error("Fixer output did not pass review.");
        }
        const mode = (await stat(file)).mode & 0o777;
        await writeFileAtomic(file, candidate, mode, beforeFixHash);
        fixed.push(...edits.map(({ finding, replacement }) => ({ ...finding, replacement })));
        markdown = candidate;
        scope = nextScope;
        result = verified;
        findings = remaining;
      } catch (error) {
        warnings.add(String(error));
        break;
      }
    }

    const current = await readFile(file, "utf8");
    if (current !== markdown) {
      warnings.add("Document changed on disk during review.");
      try {
        await queueExemplars(repoRoot, extractExemplarPairs(markdown, current, docConfig.surface, relative, "human_edit"));
      } catch (error) {
        warnings.add("Could not queue the concurrent IDE edit: " + String(error));
      }
      result = await scan(current);
      findings = classify(result, current);
    }
    await saveDocumentBaseline(repoRoot, slug, relative, current, result.scan);
    return { fixed, ...findings, warnings: [...warnings], scan: result.scan };
  }, 30_000);
}

export function formatReviewAndFix(result: Awaited<ReturnType<typeof reviewAndFixDocument>>): string {
  const compact = (value: string) => JSON.stringify(value.length > 200 ? value.slice(0, 197) + "..." : value);
  return [
    ...(result.fixed.length ? ["Auto-fixed:", ...result.fixed.map(fix => "- [" + fix.rule + "] " + compact(fix.quote) + " -> " + compact(fix.replacement))] : []),
    ...(result.blocking.length ? ["Unresolved blocking rules:", ...result.blocking.map(finding => "- [" + finding.rule + "] " + compact(finding.quote) + " " + (finding.suggestion ?? finding.detail))] : []),
    ...(result.advisory.length ? ["Advisory hints:", ...result.advisory.map(finding => "- [" + finding.rule + "] " + compact(finding.quote) + " " + (finding.suggestion ?? finding.detail))] : []),
    ...result.warnings,
  ].join("\n");
}
