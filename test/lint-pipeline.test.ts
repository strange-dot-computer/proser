import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runLintPipeline } from "../src/roles/lint-pipeline.js";
import { createDefaultConfig, resolveRoleConfig } from "../src/workspace/config.js";
import type { CompiledReviewRule, LlmRequest, LlmResponse } from "../src/types.js";

const repos: string[] = [];
afterEach(async () => {
  await Promise.all(repos.splice(0).map(repo => rm(repo, { recursive: true, force: true })));
});
const response = (value: unknown): LlmResponse => ({ text: JSON.stringify(value), toolCalls: [], stopReason: "stop" });
const focused = (id: string): CompiledReviewRule => ({ id, rule: "Check " + id, kind: "focused_scan" });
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
  it("caches compiled deterministic checks and invalidates on guide changes", async () => {
    const params = await fixture(async () => response({ rules: [{ id: "period", rule: "No periods", kind: "deterministic", check: "heading-trailing-period" }] }), "# Demo.");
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
      return response({ rules: [{ id: "heading", rule: "Shadow heading rule", kind: "deterministic", check: "heading-trailing-period" }] });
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
