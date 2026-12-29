import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewAndFixDocument } from "../src/roles/review-and-fix.js";
import { runLintPipeline } from "../src/roles/lint-pipeline.js";
import { createDefaultConfig, resolveRoleConfig } from "../src/workspace/config.js";
import type { CompiledReviewRule, LlmRequest, LlmResponse } from "../src/types.js";

const repos: string[] = [];
afterEach(async () => {
  await Promise.all(repos.splice(0).map(repo => rm(repo, { recursive: true, force: true })));
});
const response = (value: unknown): LlmResponse => ({ text: JSON.stringify(value), toolCalls: [], stopReason: "stop" });
const focused = (id: string): CompiledReviewRule => ({ id, rule: "Check wording", kind: "focused_scan" });
const finding = (quote: string) => ({ quote, detail: "Check wording", suggestion: "Original fix" });
async function fixture(complete: (request: LlmRequest) => Promise<LlmResponse>, draft = "# Demo\n\nOne phrase. Two phrases. Three phrases.") {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-lint-"));
  repos.push(repoRoot);
  await mkdir(path.join(repoRoot, ".proser"));
  const guide = path.join(repoRoot, ".proser/REVIEW.md");
  await writeFile(guide, "- Check wording");
  await writeFile(path.join(repoRoot, "README.md"), draft);
  const config = createDefaultConfig();
  config.defaults = { provider: "mock", model: "mock" };
  return { repoRoot, guide, config, docConfig: { target: "README.md", surface: "readme" }, llm: { complete: vi.fn(complete) } };
}

describe("lint pipeline", () => {

  function fixerModel(rule: string, findings: Array<{ quote: string; rule?: string; codeComment?: boolean }>,
    replacements: Array<{ index: number; replacement: string }>) {
    return async (request: LlmRequest) => {
      const content = String(request.messages[0].content);
      switch (request.tools?.[0]?.name) {
        case "submit_compiled_review": return response({ rules: [{ id: "voice", rule, kind: "focused_scan" }] });
        case "submit_lint_scan": return response({ findings: findings.filter(item => content.split("\n\nRules:")[0].includes(item.quote))
          .map(item => ({ ...finding(item.quote), rule: "voice", ...item })) });
        case "submit_lint_moderation": {
          const candidates: { id: string }[] = JSON.parse(content.split("Candidates:\n")[1]);
          return response({ verdicts: candidates.map(({ id }) => ({ id, verdict: "keep_blocking" })) });
        }
        default: return response({ edits: replacements });
      }
    };
  }

  it("protects dictated text inside a finding without treating standalone punctuation as dictated", async () => {
    const dash = "\u2014";
    const dictated = "Keep the exact phrase in context.";
    const initial = "# Demo\n\n" + dictated + "\n\nThis applies" + dash + "even here.\n";
    const params = await fixture(fixerModel("Check wording.", [{ quote: dictated }], []), initial);
    await writeFile(params.guide, "Check wording.");
    params.config.lint = { forbidEmDash: true };
    const result = await reviewAndFixDocument({ ...params, slug: "readme",
      userPrompt: 'Preserve "the exact phrase"' + dash + "other wording can change." });
    expect(result.advisory).toMatchObject([{ quote: dictated }]);
    expect(result.fixed).toMatchObject([{ rule: "em-dash", quote: dash }]);
    expect(await readFile(path.join(params.repoRoot, "README.md"), "utf8")).toBe(initial.replace(dash, ","));
  });

  it.each([
    {
      name: "a replacement swallowing a section heading",
      initial: "# Demo\n\nProse to fix.\n## Keep this section\nBody to keep.\n",
      quotes: [{ quote: "Prose to fix.\n## Keep this section\nBody to keep." }],
      replacements: [{ index: 0, replacement: "Rewritten.\n## Substitute section\nDifferent body." }],
    },
    {
      name: "a regression masked by a lower overall finding count",
      initial: "# Demo\n\nFirst defect.\n\nSecond defect.\n\nThird defect.\n",
      quotes: ["First defect.", "Second defect.", "Third defect.", "New defect."].map(quote => ({ quote })),
      replacements: [
        { index: 0, replacement: "New defect." },
        { index: 1, replacement: "Second fix." },
        { index: 2, replacement: "Third fix." },
      ],
    },
    {
      name: "a target still blocking after other edits improve",
      initial: "# Demo\n\nFirst defect.\n\nSecond defect.\n",
      quotes: ["First defect.", "Second defect."].map(quote => ({ quote })),
      replacements: [{ index: 0, replacement: "Still has First defect." }, { index: 1, replacement: "Second fix." }],
    },
  ])("rejects $name", async ({ initial, quotes, replacements }) => {
    const params = await fixture(fixerModel("Check wording.", quotes, replacements), initial);
    await writeFile(params.guide, "Check wording.");
    expect((await reviewAndFixDocument({ ...params, slug: "readme" })).fixed).toEqual([]);
    expect(await readFile(path.join(params.repoRoot, "README.md"), "utf8")).toBe(initial);
  });

  it.each([
    ["Review code comments for wording.", "python", "# Foggy phrase.", true],
    ["Skip code comments while reviewing wording.", "python", "# Foggy phrase.", false],
    ["Review normal prose for wording.", "python", "# Foggy phrase.", false],
    ["Review code comments for wording.", "", "# Foggy phrase.", false],
    ["Review code comments for wording.", "javascript", "# Foggy phrase.", false],
    ["Review code comments for wording.", "python", 'value = """\n# Foggy phrase.\n"""', false],
  ] as const)("uses rule and fence syntax to protect code (%s / %s / %s)", async (rule, language, code, allowed) => {
    const initial = "# Demo\n\n" + "```" + language + "\n" + code + "\n```\n";
    const params = await fixture(fixerModel(rule, [{ quote: "Foggy phrase.", codeComment: true }],
      [{ index: 0, replacement: "Clear comment." }]), initial);
    await writeFile(params.guide, rule);
    const result = await reviewAndFixDocument({ ...params, slug: "readme" });
    expect(result.fixed).toHaveLength(allowed ? 1 : 0);
    expect(await readFile(path.join(params.repoRoot, "README.md"), "utf8"))
      .toBe(allowed ? initial.replace("Foggy phrase.", "Clear comment.") : initial);
  });

  it("falls back when the compiler preserves triggers but drops their heading scope", async () => {
    const params = await fixture(async request => {
      if (request.tools?.[0].name === "submit_compiled_review") {
        return response({ rules: [{ ...focused("voice"), rule: 'Flag "This is ready" when it introduces a section.' }] });
      }
      expect(request.messages[0].content).toContain("## Only in tutorials");
      expect(request.messages[0].content).toContain('This is ready');
      return response({ findings: [] });
    });
    await writeFile(params.guide, '## Only in tutorials\n\n- Flag "This is ready" when it introduces a section.');
    const result = await runLintPipeline(params);
    expect(result.warnings).toEqual([expect.stringContaining("Compiler omitted")]);
    expect(params.llm.complete).toHaveBeenCalledTimes(2);
  });
  it("retains literal triggers when compilation drops them", async () => {
    const params = await fixture(async request => {
      if (request.tools?.[0].name === "submit_compiled_review") {
        return response({ rules: [{ ...focused("voice"), rule: "Check distal demonstratives in prose transitions." }] });
      }
      expect(request.messages[0]).toMatchObject({ content: expect.stringContaining("That gives you a payoff") });
      return response({ findings: [] });
    });
    await writeFile(params.guide, '- Check distal demonstratives like "That gives you a payoff".');
    expect((await runLintPipeline(params)).warnings).toContainEqual(expect.stringContaining("Review rule compilation"));
  });

  it("keeps only findings attributable to the supplied review rules in automatic review", async () => {
    const params = await fixture(async request => {
      if (request.tools?.[0].name === "submit_compiled_review") return response({ rules: [focused("voice")] });
      if (request.role === "lintScanner") {
        return response({ findings: [
          { ...finding("One phrase."), rule: "voice" },
          { ...finding("Two phrases."), rule: "invented-rule" },
        ] });
      }
      return response({ verdicts: [{ id: "1", verdict: "keep_blocking" }, { id: "2", verdict: "keep_blocking" }] });
    });
    expect((await runLintPipeline({ ...params, explicitRulesOnly: true })).findings).toMatchObject([
      { quote: "One phrase.", rule: "voice", severity: "blocking" },
    ]);
  });

  it("preserves an IDE edit during the Fixer pass and queues the human revision", async () => {
    const initial = "# Demo\n\nFoggy claim.\n\nOptional detail.\n";
    const external = initial.replace("Optional detail.", "A human revised the detail.");
    const params = await fixture(async request => {
      if (request.tools?.[0].name === "submit_compiled_review") return response({ rules: [focused("voice")] });
      const content = String(request.messages[0].content);
      if (request.role === "lintScanner") {
        return response({ findings: [
          ...(content.includes("Foggy claim.") ? [{ ...finding("Foggy claim."), rule: "voice" }] : []),
          ...(content.includes("Optional detail.") ? [{ ...finding("Optional detail."), rule: "voice" }] : []),
        ] });
      }
      if (request.role === "lintModerator") {
        const candidates = JSON.parse(content.split("Candidates:\n")[1]) as { id: string; quote: string }[];
        return response({ verdicts: candidates.map(({ id, quote }) => ({
          id, verdict: quote === "Foggy claim." ? "keep_blocking" : "keep_advisory",
        })) });
      }
      const targets = JSON.parse(content).targets;
      expect(targets).toMatchObject([{ index: 0, quote: "Foggy claim." }]);
      await writeFile(path.join(params.repoRoot, "README.md"), external);
      return response({ edits: [{ index: 0, replacement: "Run the command to generate a report." }] });
    }, initial);
    const result = await reviewAndFixDocument({ ...params, slug: "readme" });
    expect(result.fixed).toEqual([]);
    expect(result.warnings).toContainEqual(expect.stringContaining("Fixer write skipped"));
    expect(await readFile(path.join(params.repoRoot, "README.md"), "utf8")).toBe(external);
    expect(await readFile(path.join(params.repoRoot, ".proser/state/snapshots/readme.last.md"), "utf8")).toBe(external);
    const pending = JSON.parse(await readFile(path.join(params.repoRoot, ".proser/state/pending-exemplars.json"), "utf8"));
    expect(pending).toMatchObject([{ source: "human_edit", before: "Optional detail.", after: "A human revised the detail." }]);
  });

  it("caches compiled deterministic checks and invalidates on guide changes", async () => {
    const params = await fixture(async () => response({ rules: [{ id: "period", rule: "No heading periods. Check wording", kind: "deterministic", check: "heading-trailing-period" }] }), "# Demo.");
    expect((await runLintPipeline(params)).deterministic).toMatchObject([{ kind: "heading-trailing-period" }]);
    await runLintPipeline(params);
    expect(params.llm.complete).toHaveBeenCalledTimes(1);
    const cache = path.join(params.repoRoot, ".proser/state/compiled-review-rules.json");
    const previous = JSON.parse(await readFile(cache, "utf8")).hash;
    await writeFile(params.guide, "- No heading periods.");
    await runLintPipeline(params);
    expect(params.llm.complete).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await readFile(cache, "utf8")).hash).not.toBe(previous);
  });

  it.each([" ", "/(/", "/(a+)+/", "/(a)\\1/", "/abc/z"])("rejects unsafe or invalid pattern %s", async pattern => {
    const params = await fixture(async request => request.tools?.[0].name === "submit_compiled_review"
      ? response({ rules: [{ id: "bad", rule: "Bad", kind: "deterministic", check: "banned-pattern", patterns: [pattern] }] })
      : response({ findings: [] }));
    const result = await runLintPipeline(params);
    expect(result.warnings).toContainEqual(expect.stringContaining("Review rule compilation"));
    await expect(readFile(path.join(params.repoRoot, ".proser/state/compiled-review-rules.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("recompiles an empty cache and reports plan and model provenance", async () => {
    let clean = false;
    const params = await fixture(async request => request.tools?.[0].name === "submit_compiled_review"
      ? response({ rules: [focused("voice"), { id: "macro", rule: "Whole", kind: "macro_reviewer" }] })
      : request.role === "lintScanner" ? response({ findings: clean ? [] : [finding("One phrase.")] })
      : response({ verdicts: [{ id: "1", verdict: "drop" }] }));
    const first = await runLintPipeline(params);
    expect(first.plan).toEqual({ hash: expect.any(String), cached: false, deterministicCount: 0, focusedCount: 1, macroCount: 1 });
    expect(first.models).toEqual({ scanner: "mock/mock", moderator: "mock/mock" });
    clean = true;
    const cached = await runLintPipeline(params);
    expect(cached.plan?.cached).toBe(true);
    expect(cached.models).toEqual({ scanner: "mock/mock" });
    const file = path.join(params.repoRoot, ".proser/state/compiled-review-rules.json");
    await writeFile(file, JSON.stringify({ hash: first.plan?.hash, rules: [] }));
    expect((await runLintPipeline(params)).plan?.cached).toBe(false);
  });

  it.each([false, true])("falls back to focused bullets on compilation failure (invalid JSON=%s)", async invalid => {
    const params = await fixture(async request => {
      if (request.tools?.[0].name === "submit_compiled_review") {
        if (invalid) return { text: "invalid JSON", toolCalls: [], stopReason: "stop" };
        throw new Error("compiler failed");
      }
      expect(request.messages[0]).toMatchObject({ content: expect.stringContaining("Check wording") });
      return response({ findings: [finding("invented quote")] });
    });
    const result = await runLintPipeline(params);
    expect(result.findings).toEqual([]);
    expect(result.warnings).toContainEqual(expect.stringContaining("Review rule compilation"));
    expect(params.llm.complete.mock.calls.map(([request]) => request.role)).toEqual(["lintScanner", "lintScanner"]);
    await expect(readFile(path.join(params.repoRoot, ".proser/state/compiled-review-rules.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([false, true])("schedules fanout independently of lens failures (long=%s)", async long => {
    let release!: () => void;
    const first = new Promise<void>(resolve => { release = resolve; });
    const started: string[] = [];
    const params = await fixture(async request => {
      if (request.tools?.[0].name === "submit_compiled_review") return response({ rules: ["a", "b", "c"].map(focused) });
      const content = String((request.messages[0] as { content: string }).content);
      const id = JSON.parse(content.split("Rules:\n")[1])[0].id;
      started.push(id);
      if (id === "a") await first;
      if (id === "b") throw new Error("lens failed");
      return response({ findings: [finding("One phrase."), finding("invented quote")] });
    }, "One phrase. " + (long ? "words ".repeat(1000) : ""));
    params.config.review = { lintStrategy: "fanout", lintModeration: false };
    const pending = runLintPipeline(params);
    await vi.waitFor(() => expect(started).toContain("a"));
    expect(started).toEqual(long ? ["a"] : ["a", "b", "c"]);
    release();
    const result = await pending;
    expect(started).toEqual(["a", "b", "c"]);
    expect(result.findings).toEqual([{ ...finding("One phrase."), severity: "advisory" }]);
    expect(result.warnings).toContainEqual(expect.stringContaining("lens failed"));
  });

  it.each([false, true])("moderates grounded candidate IDs and retains findings on failure (failure=%s)", async failure => {
    const params = await fixture(async request => {
      if (request.tools?.[0].name === "submit_compiled_review") return response({ rules: [focused("voice")] });
      if (request.role === "lintScanner") return response({ findings: ["One phrase.", "Two phrases.", "Three phrases.", "invented"].map(finding) });
      if (failure) throw new Error("moderator unavailable");
      return response({ verdicts: [
        { id: "1", verdict: "drop", dropReason: "Fine as written" },
        { id: "2", verdict: "keep_blocking", suggestion: "New fix" },
        { id: "3", verdict: "keep_advisory" },
      ] });
    });
    const result = await runLintPipeline(params);
    expect(result.findings).toEqual(failure
      ? ["One phrase.", "Two phrases.", "Three phrases."].map(quote => ({ ...finding(quote), severity: "advisory" }))
      : [{ ...finding("Two phrases."), severity: "blocking", suggestion: "New fix" }, { ...finding("Three phrases."), severity: "advisory" }]);
    expect(result.dropped).toEqual(failure ? [] : [{ id: "1", quote: "One phrase.", reason: "Fine as written" }]);
    expect(result.warnings.length > 0).toBe(failure);
  });

  it("skips all neural calls without review inputs and compiles active review shadow entries", async () => {
    const params = await fixture(async request => {
      expect(request.tools?.[0].name).toBe("submit_compiled_review");
      expect(JSON.stringify(request.messages)).toContain("Shadow heading rule");
      return response({ rules: [{ id: "heading", rule: String(request.messages[0].content), kind: "deterministic", check: "heading-trailing-period" }] });
    }, "# Demo.");
    await rm(params.guide);
    await runLintPipeline(params);
    expect(params.llm.complete).not.toHaveBeenCalled();
    await mkdir(path.join(params.repoRoot, ".proser/state"), { recursive: true });
    await writeFile(path.join(params.repoRoot, ".proser/state/shadow-rubric.json"), JSON.stringify([
      { id: "review", title: "Heading", rule: "Shadow heading rule", target: "review", status: "active" },
      { id: "taste", title: "Taste", rule: "Unrelated rule", target: "taste", status: "active" },
    ]));
    expect((await runLintPipeline(params)).deterministic).toMatchObject([{ kind: "heading-trailing-period" }]);
    expect(params.llm.complete).toHaveBeenCalledTimes(1);
  });

  it("retains an advisory with its scanner suggestion when moderation omits its ID", async () => {
    const params = await fixture(async request => {
      if (request.tools?.[0].name === "submit_compiled_review") return response({ rules: [focused("voice")] });
      if (request.role === "lintScanner") return response({ findings: [finding("One phrase.")] });
      return response({ verdicts: [] });
    });
    const result = await runLintPipeline(params);
    expect(result.findings).toEqual([{ ...finding("One phrase."), severity: "advisory" }]);
    expect(result.warnings).toContain("Missing moderation verdict for candidate 1");
  });

  it.each(["single_pass", "clustered", "auto"] as const)("routes %s strategy through model metadata and lenses", async strategy => {
    const params = await fixture(async request => request.tools?.[0].name === "submit_compiled_review"
      ? response({ rules: ["a", "b", "c"].map(focused) }) : response({ findings: [] }));
    params.config.review = { lintStrategy: strategy };
    const result = await runLintPipeline({ ...params, llm: { ...params.llm, supportsPromptCache: () => true } });
    expect(result.strategy).toBe(strategy === "auto" ? "fanout" : strategy);
    expect(params.llm.complete).toHaveBeenCalledTimes(strategy === "single_pass" ? 2 : strategy === "clustered" ? 3 : 4);
  });

  it("inherits critic and default model fields while retaining role reasoning defaults", () => {
    const config = createDefaultConfig();
    config.defaults = { provider: "default", model: "default" };
    expect(resolveRoleConfig(config, "lintScanner")).toEqual({ ...config.defaults, reasoning: "low" });
    config.roles.critic = { provider: "critic", model: "critic" };
    expect(resolveRoleConfig(config, "lintModerator")).toEqual({ ...config.roles.critic, reasoning: "medium" });
    config.roles.lintScanner = { model: "scanner" };
    expect(resolveRoleConfig(config, "lintScanner")).toEqual({ provider: "critic", model: "scanner", reasoning: "low" });
  });
});
