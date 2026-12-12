import { markdownBodyLines } from "../markdown/sections.js";
import type { ProserLintConfig } from "../types.js";

export interface PlanLintIssue {
  code:
    | "missing-frontmatter"
    | "missing-section"
    | "imperative-heading"
    | "negative-graveyard"
    | "missing-core-takeaways"
    | "core-takeaway-overflow"
    | "plan-too-long"
    | "prose-heavy"
    | "em-dash";
  severity: "error" | "warning";
  line?: number;
  message: string;
}

export interface PlanLintResult {
  valid: boolean;
  errors: PlanLintIssue[];
  warnings: PlanLintIssue[];
}

const REQUIRED_H2_PREFIXES = [
  "reader and job",
  "opening beat",
  "narrative arc and core takeaways",
  "explicit deferrals",
  "voice and register notes",
  "verified facts and snippets",
];

const GRAVEYARD_HEADING_PATTERNS = [
  /^feedback\s+history$/i,
  /^adjustments?$/i,
  /^rules?\s+to\s+avoid$/i,
  /^do\s+not\b/i,
  /^don['’]t\b/i,
  /^constraints?\s+log$/i,
  /^anti-?patterns?\s+log$/i,
];

const IMPERATIVE_LEAD_VERBS = new Set([
  "add",
  "avoid",
  "build",
  "call",
  "check",
  "configure",
  "connect",
  "create",
  "define",
  "deploy",
  "derive",
  "disable",
  "enable",
  "ensure",
  "execute",
  "export",
  "fetch",
  "fix",
  "generate",
  "handle",
  "import",
  "initialize",
  "install",
  "invoke",
  "keep",
  "launch",
  "link",
  "load",
  "make",
  "migrate",
  "mount",
  "never",
  "open",
  "pass",
  "push",
  "read",
  "register",
  "remove",
  "replace",
  "run",
  "save",
  "send",
  "set",
  "setup",
  "start",
  "stop",
  "switch",
  "test",
  "update",
  "use",
  "validate",
  "verify",
  "write",
]);

function isImperativeHeading(headingText: string): boolean {
  const cleaned = headingText.trim().replace(/^[^a-zA-Z]+/, "");
  const firstWord = cleaned.split(/\s+/)[0]?.toLowerCase();
  if (!firstWord) return false;
  return IMPERATIVE_LEAD_VERBS.has(firstWord);
}

function findProseHeavyBeats(markdown: string): PlanLintIssue[] {
  const warnings: PlanLintIssue[] = [];
  let startLine = 0;
  let wordCount = 0;
  let listContentIndent = 0;

  function flush() {
    if (wordCount > 60) {
      warnings.push({
        code: "prose-heavy",
        severity: "warning",
        line: startLine,
        message: `This beat spans ${wordCount} words. Keep the editorial intent in a short bullet.`,
      });
    }
    wordCount = 0;
  }

  for (const { text, line, fenced } of markdownBodyLines(markdown)) {
    if (fenced || !text.trim() || /^\s*#{1,6}\s/.test(text)) {
      flush();
      continue;
    }
    const indent = (text.match(/^[ \t]*/)?.[0] ?? "").replace(/\t/g, "    ").length;
    if (indent < listContentIndent) listContentIndent = 0;
    if (indent >= listContentIndent + 4) {
      flush();
      continue;
    }

    const bullet = /^\s*((?:[-+*]|\d+[.)])[ \t]+)/.exec(text);
    if (bullet) {
      flush();
      listContentIndent = indent + bullet[1].length;
    }
    if (!wordCount) startLine = line;
    const prose = bullet ? text.slice(bullet[0].length) : text;
    wordCount += prose.match(/\S+/g)?.length ?? 0;
  }
  flush();
  return warnings;
}

export function lintPlan(markdown: string, options?: ProserLintConfig): PlanLintResult {
  const requireFrontmatter = options?.requireFrontmatter ?? false;
  const requireDefaultSections = options?.requireDefaultSections ?? false;
  const forbidImperativeHeadings = options?.forbidImperativeHeadings ?? false;
  const requireCoreTakeaways = options?.requireCoreTakeaways ?? false;
  const maxTakeawaysPerSection = options?.maxTakeawaysPerSection ?? 4;
  const forbidEmDash = options?.forbidEmDash ?? false;
  const maxLines = options?.maxPlanLines ?? 140;

  const issues = findProseHeavyBeats(markdown);
  const lines = markdown.split("\n");

  if (requireFrontmatter && (!markdown.startsWith("---\n") || markdown.indexOf("\n---", 4) === -1)) {
    issues.push({
      code: "missing-frontmatter",
      severity: "error",
      line: 1,
      message: "Plan must start with YAML frontmatter (doc, surface, target_length).",
    });
  }

  const foundH2s = new Set<string>();
  let inNarrativeArc = false;
  let currentH3: {
    title: string;
    line: number;
    hasTakeawaysBlock: boolean;
    takeawayCount: number;
  } | null = null;
  let inTakeawaysList = false;

  const flushH3 = () => {
    if (currentH3) {
      if (requireCoreTakeaways && (!currentH3.hasTakeawaysBlock || currentH3.takeawayCount === 0)) {
        issues.push({
          code: "missing-core-takeaways",
          severity: "error",
          line: currentH3.line,
          message: `Section "${currentH3.title}" must include a "- **Core takeaways:**" list with 1 to ${maxTakeawaysPerSection} takeaways.`,
        });
      } else if (requireCoreTakeaways && currentH3.takeawayCount > maxTakeawaysPerSection) {
        issues.push({
          code: "core-takeaway-overflow",
          severity: "error",
          line: currentH3.line,
          message: `Section "${currentH3.title}" has ${currentH3.takeawayCount} Core Takeaways (max ${maxTakeawaysPerSection}). Split the section or move details to Explicit Deferrals.`,
        });
      }
    }
    currentH3 = null;
    inTakeawaysList = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    if (forbidEmDash && line.includes("\u2014")) {
      issues.push({
        code: "em-dash",
        severity: "error",
        line: lineNum,
        message: "Unicode U+2014 em dash is forbidden by lint.forbidEmDash.",
      });
    }

    const h2Match = /^##\s+(.+?)\s*$/.exec(line);
    if (h2Match) {
      flushH3();
      const title = h2Match[1].trim();
      const lower = title.toLowerCase();
      foundH2s.add(lower);
      inNarrativeArc = lower.startsWith("narrative arc and core takeaways");

      // Always-on harness invariant: forbid negative-constraint graveyard sections.
      if (GRAVEYARD_HEADING_PATTERNS.some((re) => re.test(title))) {
        issues.push({
          code: "negative-graveyard",
          severity: "error",
          line: lineNum,
          message: `Forbidden negative-constraint graveyard section "## ${title}". Reconcile feedback in place instead.`,
        });
      }
      continue;
    }

    if (inNarrativeArc) {
      const h3Match = /^###\s+(.+?)\s*$/.exec(line);
      if (h3Match) {
        flushH3();
        const title = h3Match[1].trim();
        currentH3 = { title, line: lineNum, hasTakeawaysBlock: false, takeawayCount: 0 };
        if (forbidImperativeHeadings && isImperativeHeading(title)) {
          issues.push({
            code: "imperative-heading",
            severity: "error",
            line: lineNum,
            message: `Heading "### ${title}" starts with an imperative verb. Use a topic noun phrase or natural gerund instead.`,
          });
        }
        continue;
      }

      if (currentH3) {
        if (/^-\s+\*\*Core takeaways?:\*\*/i.test(line.trim())) {
          currentH3.hasTakeawaysBlock = true;
          inTakeawaysList = true;
          continue;
        }
        if (inTakeawaysList) {
          if (/^\s{2,}-\s+\S/.test(line)) {
            currentH3.takeawayCount += 1;
          } else if (/^-\s+\*\*/.test(line.trim())) {
            inTakeawaysList = false;
          }
        }
      }
    }
  }
  flushH3();

  if (requireDefaultSections) {
    const usesLockedPlan = foundH2s.has("locked invariants") || foundH2s.has("active angle");
    const requiredSections = usesLockedPlan ? ["locked invariants", "active angle"] : REQUIRED_H2_PREFIXES;
    for (const required of requiredSections) {
      const present = Array.from(foundH2s).some((h) => h.startsWith(required));
      if (!present) {
        issues.push({
          code: "missing-section",
          severity: "error",
          message: `Missing required plan section starting with "## ${required}".`,
        });
      }
    }
  }

  if (lines.length > maxLines) {
    issues.push({
      code: "plan-too-long",
      severity: "warning",
      message: `Plan is ${lines.length} lines (target under ~${maxLines} lines). Consider splitting or deferring secondary topics.`,
    });
  }

  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}
