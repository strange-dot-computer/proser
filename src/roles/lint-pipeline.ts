import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  CompiledReviewPlan, CompiledReviewRule, DocConfig, LintFinding,
  LintPipelineResult, ScanSnapshot, LlmClient, LlmToolDefinition, ProserConfig, ReviewerLintWarning,
} from "../types.js";
import { resolveReviewGuide, resolveRoleConfig, resolveStaticScanOptions, resolveTasteGuide, resolveRepoPath } from "../workspace/config.js";
import { ensureProserStateDir, readTextIfExists, writeFileAtomic } from "../workspace/fs.js";
import { loadShadowRubric, renderShadowRubricForReviewer } from "../workspace/shadow-rubric.js";
import { runStaticScan } from "../scanner/static-scanner.js";
import { isQuoteGroundedInDoc, normalizeForQuoteMatch } from "./critic.js";
import { completeWithTerminalTool, SUBMIT_COMPILED_REVIEW_TOOL, SUBMIT_LINT_SCAN_TOOL, SUBMIT_LINT_MODERATION_TOOL } from "./structured-output.js";

interface PipelineParams {
  repoRoot: string;
  docConfig: DocConfig;
  config: ProserConfig;
  llm: LlmClient;
  draft?: string;
  reviewDraft?: string;
  explicitRulesOnly?: boolean;
  strategy?: NonNullable<NonNullable<ProserConfig["review"]>["lintStrategy"]>;
}

function validPattern(pattern: string): boolean {
  if (!pattern.trim()) return false;
  const literal = /^\/(.+)\/([a-z]*)$/.exec(pattern);
  if (!literal) return true;
  const [, body, flags] = literal;
  if (/\\[1-9]/.test(body) || /\([^)]*(?:[+*?]|\{\d+,?\d*\})[^)]*\)[+*?{]/.test(body)) return false;
  try { new RegExp(body, flags.replace(/g/g, "")); return true; } catch { return false; }
}

function validRules(value: unknown): value is CompiledReviewRule[] {
  return Array.isArray(value) && value.every(rule => rule && typeof rule.id === "string" &&
    typeof rule.rule === "string" && ["deterministic", "focused_scan", "macro_reviewer"].includes(rule.kind) &&
    (rule.lens === undefined || typeof rule.lens === "string") &&
    (rule.kind !== "deterministic" || (
      ["heading-trailing-period", "unformatted-keyword-heading", "repeated-opener", "em-dash", "banned-pattern"].includes(rule.check) &&
      (rule.patterns === undefined || Array.isArray(rule.patterns) && rule.patterns.every((p: unknown) => typeof p === "string")) &&
      (rule.check !== "banned-pattern" || rule.patterns?.length > 0 && rule.patterns.every(validPattern)) &&
      (rule.keywords === undefined || Array.isArray(rule.keywords) && rule.keywords.every((p: unknown) => typeof p === "string")) &&
      (rule.check !== "unformatted-keyword-heading" || rule.keywords?.length > 0) &&
      (rule.minRun === undefined || Number.isInteger(rule.minRun) && rule.minRun > 0)
    )));
}

async function call<T>(params: PipelineParams, role: "lintScanner" | "lintModerator", tool: LlmToolDefinition, systemPrompt: string, content: string): Promise<T> {
  return completeWithTerminalTool<T>({
    llm: params.llm, tool, retryInvalidOutput: false,
    request: { role, ...resolveRoleConfig(params.config, role), systemPrompt, messages: [{ role: "user", content }] },
  });
}

function reviewChunks(source: string): string[] {
  const headings: { level: number; text: string }[] = [];
  const chunks: string[] = [];
  for (const chunk of source.split(/\r?\n(?=(?: {0,3}#{1,6} |[-*+] |\d+[.)] ))/).map(text => text.trim()).filter(Boolean)) {
    const heading = /^(#{1,6}) +[^\n]+/.exec(chunk);
    if (!heading) {
      chunks.push([...headings.map(item => item.text), chunk].join("\n"));
      continue;
    }
    const level = heading[1].length;
    while (headings.length && headings.at(-1)!.level >= level) headings.pop();
    headings.push({ level, text: heading[0] });
    const body = chunk.slice(heading[0].length).trim();
    if (body) chunks.push([...headings.map(item => item.text), body].join("\n"));
  }
  return chunks;
}

function preservesReviewText(source: string, rules: CompiledReviewRule[]): boolean {
  const output = rules.map(rule => rule.rule).join("\n");
  const literals = source.match(/`+[^`\n]+`+|"[^"\n]+"|“[^”\n]+”|‘[^’\n]+’|(?<!\w)'[^'\n]+'(?!\w)/gu) ?? [];
  const ruleText = (chunk: string) => chunk.replace(/^\s*(?:[-*+] |\d+[.)] )/gm, "").replace(/\s+/g, " ").trim();
  return output.trim().length >= source.trim().length * 0.55 &&
    literals.every(text => rules.some(rule => rule.rule.includes(text))) &&
    reviewChunks(source).every(chunk => rules.some(rule => ruleText(rule.rule).includes(ruleText(chunk))));
}

async function compile(params: PipelineParams, warnings: string[]): Promise<{ rules: CompiledReviewRule[]; hash?: string; cached?: boolean }> {
  const guide = await resolveReviewGuide(params.repoRoot, params.config).catch(error => {
    warnings.push(`Review guide: ${String(error)}`);
    return null;
  });
  const shadow = params.explicitRulesOnly ? [] : await loadShadowRubric(params.repoRoot).catch(error => {
    warnings.push(`Review shadow rubric: ${String(error)}`);
    return [];
  });
  const active = shadow.filter(entry => entry.target === "review" && entry.status === "active");
  const source = [guide, renderShadowRubricForReviewer(active)].filter(Boolean).join("\n\n");
  if (!source.trim()) return { rules: [] };
  const hash = createHash("sha256").update(JSON.stringify(["4", source])).digest("hex");
  const file = path.join(params.repoRoot, ".proser/state/compiled-review-rules.json");
  try {
    const cached = JSON.parse(await readTextIfExists(file) ?? "null") as CompiledReviewPlan | null;
    if (cached?.hash === hash && validRules(cached.rules) && cached.rules.length > 0 && preservesReviewText(source, cached.rules)) return { rules: cached.rules, hash, cached: true };
  } catch { /* Rebuild disposable cache. */ }
  try {
    const result = await call<{ rules: CompiledReviewRule[] }>(params, "lintScanner", SUBMIT_COMPILED_REVIEW_TOOL,
      "Copy every rule verbatim into rule, including its active Markdown heading scope, all literal examples, trigger phrases, and exceptions. Classify every review rule. Use deterministic only for supported literal or regex banned patterns, heading punctuation, unformatted heading keywords, repeated adjacent openers, or em dashes. Supply check and relevant patterns, keywords or minRun. Classify rules with heading-scoped applicability or context-dependent exceptions as focused_scan. Use focused_scan for local phrasing with a coherent lens name; macro_reviewer for holistic editorial judgment.", source);
    if (!validRules(result.rules) || !result.rules.length) throw new Error("Invalid compiled review rules");
    if (!preservesReviewText(source, result.rules)) throw new Error("Compiler omitted or compressed rule text. Using verbatim Markdown rules.");
    try {
      await ensureProserStateDir(params.repoRoot);
      await writeFileAtomic(file, JSON.stringify({ hash, rules: result.rules }, null, 2));
    } catch (error) { warnings.push(`Review rule cache: ${String(error)}`); }
    return { rules: result.rules, hash, cached: false };
  } catch (error) {
    warnings.push(`Review rule compilation: ${String(error)}`);
    const rules = reviewChunks(source).map((rule, index): CompiledReviewRule => ({
      id: `fallback-${index + 1}`, rule, kind: "focused_scan",
      lens: [...rule.matchAll(/^#{1,6} +([^\n]+)/gm)].at(-1)?.[1],
    }));
    return { rules };
  }
}

function groups(rules: CompiledReviewRule[], strategy: "single_pass" | "clustered" | "fanout"): CompiledReviewRule[][] {
  if (strategy === "single_pass") return [rules];
  if (strategy === "fanout") return rules.map(rule => [rule]);
  const lenses = new Map<string, CompiledReviewRule[]>();
  for (const rule of rules) {
    const key = rule.lens ?? "general";
    const group = lenses.get(key) ?? [];
    group.push(rule);
    lenses.set(key, group);
  }
  const result = [...lenses.values()];
  if (result.length === 1 && rules.length > 1) {
    const middle = Math.ceil(rules.length / 2);
    return [rules.slice(0, middle), rules.slice(middle)];
  }
  return result.length > 3 ? [result[0], result[1], result.slice(2).flat()] : result;
}

export async function runLintPipeline(params: PipelineParams): Promise<LintPipelineResult> {
  return (await runLintPipelineWithScan(params)).lint;
}

export async function runLintPipelineWithScan(params: PipelineParams): Promise<{ lint: LintPipelineResult; scan: ScanSnapshot }> {
  const target = await resolveRepoPath(params.repoRoot, params.docConfig.target);
  const draft = params.draft ?? await readFile(path.join(params.repoRoot, target), "utf8");
  const warnings: string[] = [];
  const enabled = params.config.review?.lintPipeline !== false;
  const compiled = enabled ? await compile(params, warnings) : { rules: [] };
  const rules = compiled.rules;
  const options = resolveStaticScanOptions(params.config);
  for (const rule of rules.filter(rule => rule.kind === "deterministic")) {
    switch (rule.check) {
      case "em-dash": options.forbidEmDash = true; break;
      case "heading-trailing-period": options.forbidHeadingTrailingPeriod = true; break;
      case "unformatted-keyword-heading": options.headingKeywords = [...options.headingKeywords ?? [], ...rule.keywords ?? []]; break;
      case "banned-pattern": options.bannedPatterns = [...options.bannedPatterns ?? [], ...rule.patterns ?? []]; break;
      case "repeated-opener":
        if (params.config.lint?.repeatedOpenerMinRun !== 0) options.repeatedOpenerMinRun = rule.minRun ?? 3;
        break;
    }
  }
  const scan = await runStaticScan(params.repoRoot, target, options, draft);
  const result: LintPipelineResult = { deterministic: scan.lintIssues, findings: [], warnings, dropped: [] };
  if (compiled.hash) result.plan = {
    hash: compiled.hash, cached: compiled.cached === true,
    deterministicCount: rules.filter(rule => rule.kind === "deterministic").length,
    focusedCount: rules.filter(rule => rule.kind === "focused_scan").length,
    macroCount: rules.filter(rule => rule.kind === "macro_reviewer").length,
  };
  const reviewDraft = params.reviewDraft ?? draft;
  const focused = rules.filter(rule => rule.kind === "focused_scan" || (params.explicitRulesOnly && rule.kind === "macro_reviewer"));
  if (!focused.length) return { lint: result, scan };
  const requested = params.strategy ?? params.config.review?.lintStrategy ?? "auto";
  let strategy: "single_pass" | "clustered" | "fanout" = requested === "auto" ? "clustered" : requested;
  if (requested === "auto") {
    try {
      const role = resolveRoleConfig(params.config, "lintScanner");
      if (params.llm.supportsPromptCache?.(role.provider, role.model)) strategy = "fanout";
    } catch { /* Each lens reports missing model configuration independently. */ }
  }
  result.strategy = strategy;
  try { const role = resolveRoleConfig(params.config, "lintScanner"); result.models = { scanner: `${role.provider}/${role.model}` }; } catch { /* The scan reports configuration errors. */ }
  const lenses = groups(focused, strategy);
  async function scanLens(lens: CompiledReviewRule[]): Promise<ReviewerLintWarning[]> {
    try {
      const response = await call<{ findings: ReviewerLintWarning[] }>(params, "lintScanner", SUBMIT_LINT_SCAN_TOOL,
        "Find all local violations of the supplied rules with high recall. Quote the exact draft text, give the rule ID, detail and concrete suggestion. Skip fenced code unless a rule targets code comments. Return an empty array when clean.",
        `Draft:\n${reviewDraft}\n\nRules:\n${JSON.stringify(lens)}`);
      if (!Array.isArray(response.findings)) throw new Error("Invalid lint scan response");
      const grounded = response.findings.filter(finding => finding && typeof finding.quote === "string" &&
        typeof finding.detail === "string" && typeof finding.suggestion === "string" && isQuoteGroundedInDoc(finding.quote, reviewDraft));
      if (!params.explicitRulesOnly) return grounded;
      return grounded.flatMap(finding => {
        const rule = finding.rule ?? (lens.length === 1 ? lens[0].id : undefined);
        return lens.some(item => item.id === rule) ? [{ ...finding, rule }] : [];
      });
    } catch (error) {
      warnings.push(`Lint scanner: ${String(error)}`);
      return [];
    }
  }
  const scans = draft.length / 4 >= 1200 && lenses.length > 1
    ? [await scanLens(lenses[0]), ...await Promise.all(lenses.slice(1).map(scanLens))]
    : await Promise.all(lenses.map(scanLens));
  const unique = new Map<string, ReviewerLintWarning>();
  for (const finding of scans.flat()) {
    const quoteKey = normalizeForQuoteMatch(finding.quote);
    const key = params.explicitRulesOnly ? JSON.stringify([finding.rule, quoteKey]) : quoteKey;
    if (!unique.has(key)) unique.set(key, finding);
  }
  const candidates = [...unique.values()].map((finding, index) => ({ ...finding, id: String(index + 1) }));
  if (!candidates.length) return { lint: result, scan };
  let verdicts: { id: string; verdict: string; dropReason?: string; suggestion?: string }[] = [];
  const moderate = params.config.review?.lintModeration !== false;
  if (moderate) {
    try {
      const role = resolveRoleConfig(params.config, "lintModerator");
      result.models = { ...result.models, moderator: `${role.provider}/${role.model}` };
      const taste = await resolveTasteGuide(params.repoRoot, params.config);
      const response = await call<{ verdicts: typeof verdicts }>(params, "lintModerator", SUBMIT_LINT_MODERATION_TOOL,
        "Moderate each grounded lint candidate. Drop false positives. Keep material violations as blocking and minor issues as advisory. Upgrade suggestions to fit the author's voice. Return a verdict for every ID.",
        `Draft:\n${reviewDraft}\n\nTaste guide:\n${taste ?? ""}\n\nCandidates:\n${JSON.stringify(candidates)}`);
      if (!Array.isArray(response.verdicts)) throw new Error("Invalid moderation response");
      verdicts = response.verdicts;
    } catch (error) { warnings.push(`Lint moderation: ${String(error)}`); }
  }
  for (const { id, ...finding } of candidates) {
    const verdict = verdicts.find(item => item?.id === id);
    if (verdict?.verdict === "drop") {
      result.dropped.push({ id, quote: finding.quote, reason: verdict.dropReason ?? "" });
      continue;
    }
    if (moderate && !["keep_blocking", "keep_advisory"].includes(verdict?.verdict ?? "")) warnings.push(`Missing moderation verdict for candidate ${id}`);
    const commentRule = focused.find(rule => rule.id === finding.rule);
    const { codeComment: _untrusted, ...groundedFinding } = finding as LintFinding;
    const commentText = commentRule?.rule ?? "";
    const targetsComments = /\b(?:code|source) comments?\b/i.test(commentText) &&
      !/\b(?:skip|ignore|exclude|not|outside|never)\b[^.!?]*\b(?:code|source) comments?\b/i.test(commentText);
    const kept: LintFinding = {
      ...groundedFinding, ...(targetsComments ? { codeComment: true } : {}),
      severity: verdict?.verdict === "keep_blocking" ? "blocking" : "advisory",
      suggestion: ["keep_blocking", "keep_advisory"].includes(verdict?.verdict ?? "") &&
        typeof verdict?.suggestion === "string" && verdict.suggestion.trim() ? verdict.suggestion : finding.suggestion,
    };
    result.findings.push(kept);
  }
  return { lint: result, scan };
}
