export interface PlanLintIssue {
  code:
    | "missing-frontmatter"
    | "missing-section"
    | "imperative-heading"
    | "negative-graveyard"
    | "core-truth-overflow"
    | "plan-too-long"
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
  "narrative arc and core truths",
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

export function lintPlan(markdown: string, options?: { maxLines?: number }): PlanLintResult {
  const maxLines = options?.maxLines ?? 140;
  const issues: PlanLintIssue[] = [];
  const lines = markdown.split("\n");

  if (!markdown.startsWith("---\n") || markdown.indexOf("\n---", 4) === -1) {
    issues.push({
      code: "missing-frontmatter",
      severity: "error",
      line: 1,
      message: "Plan must start with YAML frontmatter (doc, surface, target_length).",
    });
  }

  const foundH2s = new Set<string>();
  let inNarrativeArc = false;
  let currentH3: { title: string; line: number; coreTruthCount: number } | null = null;
  let inCoreTruthsList = false;

  const flushH3 = () => {
    if (currentH3 && currentH3.coreTruthCount > 4) {
      issues.push({
        code: "core-truth-overflow",
        severity: "error",
        line: currentH3.line,
        message: `Section "${currentH3.title}" has ${currentH3.coreTruthCount} Core Truths (max 4). Split the section or move details to Explicit Deferrals.`,
      });
    }
    currentH3 = null;
    inCoreTruthsList = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    if (line.includes("\u2014")) {
      issues.push({
        code: "em-dash",
        severity: "error",
        line: lineNum,
        message: "Unicode U+2014 em dash is forbidden in Proser plans and docs.",
      });
    }

    const h2Match = /^##\s+(.+?)\s*$/.exec(line);
    if (h2Match) {
      flushH3();
      const title = h2Match[1].trim();
      const lower = title.toLowerCase();
      foundH2s.add(lower);
      inNarrativeArc = lower.startsWith("narrative arc and core truths");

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
        currentH3 = { title, line: lineNum, coreTruthCount: 0 };
        if (isImperativeHeading(title)) {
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
        if (/^-\s+\*\*Core truths?:\*\*/i.test(line.trim())) {
          inCoreTruthsList = true;
          continue;
        }
        if (inCoreTruthsList) {
          if (/^\s{2,}-\s+\S/.test(line)) {
            currentH3.coreTruthCount += 1;
          } else if (/^-\s+\*\*/.test(line.trim()) || line.trim() === "") {
            if (/^-\s+\*\*/.test(line.trim())) {
              inCoreTruthsList = false;
            }
          }
        }
      }
    }
  }
  flushH3();

  for (const required of REQUIRED_H2_PREFIXES) {
    const present = Array.from(foundH2s).some((h) => h.startsWith(required));
    if (!present) {
      issues.push({
        code: "missing-section",
        severity: "error",
        message: `Missing required plan section starting with "## ${required}".`,
      });
    }
  }

  if (lines.length > maxLines) {
    issues.push({
      code: "plan-too-long",
      severity: "warning",
      message: `Plan is ${lines.length} lines (target under ~120 lines). Consider splitting or deferring secondary topics.`,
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
