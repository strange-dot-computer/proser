import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadEvalFixtures } from "../src/eval/fixtures.js";
import { judgePanelKey } from "../src/eval/judge.js";
import { extractCorpus } from "../src/eval/miner.js";
import { runEvalMatrix } from "../src/eval/runner.js";
import { createDefaultConfig } from "../src/workspace/config.js";
import type { LlmClient } from "../src/types.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace() {
  const root = await mkdtemp(path.join(os.tmpdir(), "proser-eval-adapters-"));
  roots.push(root);
  return root;
}

const done = (text: string) => ({ text, toolCalls: [], stopReason: "stop" });
const verdict = (margin: string) => done(JSON.stringify({
  margin, rationale: "Editorial preference",
  pillars: { altitude: margin, voice_anti_slop: margin, grounding: margin, concision: margin },
}));
const judges = [{ provider: "anthropic", model: "claude-test" }];
const shift = "Use distinctive concrete examples.";

async function matrix(
  variants: Parameters<typeof runEvalMatrix>[0]["variants"],
  llm: LlmClient,
  runtime?: Parameters<typeof runEvalMatrix>[0]["runtime"],
) {
  const repoRoot = await workspace();
  const [source] = await loadEvalFixtures("evals/fixtures", { track: "B" });
  const fixture = {
    ...source,
    dynamicCriteria: [],
    trackB: { ...source.trackB!, critiqueTurns: [1, 7].map((turn) => ({
      turn, userCritiqueVerbatim: "Change the tone and pacing to sound less stiff.",
      targetFailureTags: ["essay-vs-docs-register", "missing-concrete-output"], expectedShift: shift,
    })) },
  };
  const config = createDefaultConfig();
  config.defaults = { provider: "openai-codex", model: "gpt-test" };
  return runEvalMatrix({
    repoRoot, config, fixtures: [fixture], track: "B", variants, llm, judges, runtime,
    calibration: { passed: true, agreementPercent: 100, pairCount: 1, panelKey: judgePanelKey(judges), positionConsistencyPercent: 100, recallByFailureTag: {}, misclassified: [] },
    maxTokens: 1_000_000,
  });
}

it("replays an append-only Fork prefix and judges real Fork and Fresh outputs by turn depth", async () => {
  const forks: Parameters<LlmClient["complete"]>[0][] = [];
  const result = await matrix(["v3_fork_fresh_pairwise"], { async complete(request) {
    if (request.role === "planner") {
      forks.push(request);
      return done("# The Fork");
    }
    if (request.role === "writer") return done("# The Fresh");
    if (request.provider !== judges[0].provider) return verdict("tie");
    const a = JSON.parse(request.messages[0].content).A.draft;
    return verdict(a.includes("The Fork") ? "A+" : "B+");
  } }, {
    cacheKey: "test-classifier",
    async classify(state, questions) {
      if ("strategy" in questions) return { strategy: { type: "choice", choice: "fork_only", probabilities: { fork_only: 1 } } };
      const paragraphs = state.paragraphs as string[] | undefined;
      if (!paragraphs) return undefined;
      return Object.fromEntries(Object.keys(questions).map((key) => [key, {
        type: "bool",
        probability: key.endsWith(":essay_preamble") && paragraphs[0] !== "# The Fresh" ? 1 : 0,
      }]));
    },
  });
  expect(forks).toHaveLength(2);
  expect(forks[0].sessionId).toBeTruthy();
  expect(forks[1].sessionId).toBe(forks[0].sessionId);
  expect(forks[1].messages.slice(0, forks[0].messages.length)).toEqual(forks[0].messages);
  expect(result.candidates.map((candidate) => candidate.forkFresh)).toEqual([
    expect.objectContaining({ fork: "# The Fork\n", fresh: "# The Fresh\n", depth: "early" }),
    expect.objectContaining({ fork: "# The Fork\n", fresh: "# The Fresh\n", depth: "mid" }),
  ]);
  expect(result.candidates.map(({ routedStrategy }) => routedStrategy)).toEqual(["fork_only", "fork_only"]);
  expect(result.metrics.classifierTriage).toEqual({ tp: 1, fp: 0, fn: 1, precision: 1, recall: 0.5 });
  expect(result.metrics.forkVsFresh).toMatchObject({ early: { forkWinRate: 1 }, mid: { forkWinRate: 1 } });
});

it("carries induced checks across Track B and exposes them to the Fresh Writer only in the ablation", async () => {
  const prompts: Record<string, string[]> = {};
  const observe = [
    { kind: "add", entry: { id: "examples", title: "Examples", rule: shift } },
    { kind: "reinforce", id: "examples" },
  ];
  let observations = 0;
  const result = await matrix(["v4_shadow_rubric", "v4_shadow_in_writer"], { async complete(request) {
    (prompts[request.role] ??= []).push(request.systemPrompt);
    if (request.role === "tasteObserver") return done(JSON.stringify({ mutations: [observe[Math.floor(observations++ / 2)]] }));
    if (request.role === "planner") return done("# Fork");
    if (request.role === "writer") return done("# Fresh");
    return verdict("tie");
  } });
  expect(result.candidates).toHaveLength(4);
  expect(observations).toBe(4);
  expect(prompts.writer.map((prompt) => prompt.includes(shift))).toEqual([false, false, false, true]);
  expect(prompts.planner.every((prompt) => !prompt.includes(shift))).toBe(true);
  expect(prompts.critic.filter((prompt) => prompt.includes(shift))).toHaveLength(8);
});

it("rejects Ultra for extraction before dispatching a transcript", async () => {
  const complete = vi.fn();
  await expect(extractCorpus({
    repoRoot: await workspace(), provider: "google-ai-ultra", model: "gemini-4-neon", windows: [], llm: { complete },
  })).rejects.toThrow(/raw.*transcript/i);
  expect(complete).not.toHaveBeenCalled();
});

it("runs calibration in the Pi extension using only the injected registry and bridges classifier answers", async () => {
  const { createPiEvalRuntime, default: registerEvalExtension } = await import("../src/pi/eval-extension.js");
  const { writeFile } = await import("node:fs/promises");
  const root = await workspace();
  const pairs = [{
    id: "pair", repo: "verdict", docPath: "guide.md", surface: "guide", split: "holdout", quoteHash: "a".repeat(64),
    rejectedExcerpt: "Bad", acceptedExcerpt: "Good", userCritiqueVerbatim: "Revise.", failureTags: ["essay_preamble"],
    generalizability: "durable_taste",
  }];
  await writeFile(path.join(root, "pairs.json"), JSON.stringify(pairs));
  const model = { id: "gemini-4-neon", provider: "google-ai-ultra", api: "google-generative-ai" as const };
  const codex = { ...model, id: "gpt-6.1-terra", provider: "openai-codex" };
  const classifier = { id: "jev-1.14", provider: "opencode", api: "typesafe-system-one" };
  const zero = { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 };
  const streamSimple = vi.fn((_model, context, _options) => {
    const draft = JSON.parse(context.messages[0].content).A.draft;
    return { result: async () => ({
      role: "assistant" as const, provider: model.provider, model: model.id, api: model.api, timestamp: 0,
      content: [{ type: "text" as const, text: verdict(draft === "Good" ? "A+" : "B+").text }],
      stopReason: "stop" as const, usage: { ...zero, totalTokens: 0, cost: zero },
    }) };
  });
  const classify = vi.fn(async (_model, _context) => ({
    stopReason: "stop" as const,
    answers: {
      strategy: { type: "choice" as const, choice: "fork_only", probabilities: { fork_only: 1 } },
      distinct: { type: "bool" as const, probability: 0.75 },
    },
  }));
  const ctx = {
    cwd: root,
    modelRegistry: {
      find: (provider: string, id: string) => [model, codex].find((entry) => entry.provider === provider && entry.id === id),
      findOfType: () => classifier,
      streamSimple, classify,
    },
  };
  const runtime = createPiEvalRuntime(ctx);
  const questions = {
    strategy: { type: "choice" as const, instructions: "Route", criteria: { fork_only: "Polish" } },
    distinct: { type: "bool" as const, instructions: "Compare drafts", criteria: { true: "Distinct", false: "Equivalent" } },
  };
  expect(await runtime.forConfig(createDefaultConfig()).classify?.({ turn: 2 }, questions)).toMatchObject({
    strategy: { type: "choice", choice: "fork_only" },
    distinct: { type: "bool", probability: 0.75 },
  });
  expect(classify).toHaveBeenCalledWith(classifier, { state: { turn: 2 }, questions }, expect.anything());

  const on = vi.fn();
  const registerFlag = vi.fn();
  const getFlag = () => JSON.stringify({
    positionals: ["calibrate"], flags: { pairs: "pairs.json", judges: "google-ai-ultra/gemini-4-neon" },
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    registerEvalExtension({ on, getFlag, registerFlag });
    expect(on.mock.calls[0][0]).toBe("session_start");
    await on.mock.calls[0][1]({}, ctx);
    expect(streamSimple).toHaveBeenCalledTimes(2);
    expect(streamSimple.mock.calls.every(([selected]) => selected === model)).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"passed": true'));
    await expect(runtime.llm.complete({
      role: "planner", provider: codex.provider, model: codex.id, reasoning: "none",
      systemPrompt: "Replay the Fork prefix.", sessionId: "fork-fixture", maxTokens: 120,
      messages: [{ role: "user", content: JSON.stringify({ A: { draft: "Good" } }) }],
    })).resolves.toMatchObject({ usage: { cacheRead: 0, cacheWrite: 0 } });
    expect(streamSimple).toHaveBeenLastCalledWith(codex, expect.anything(),
      expect.objectContaining({ sessionId: "fork-fixture", maxTokens: 120 }));
  } finally {
    log.mockRestore();
  }
});

it("falls back to the standalone LLM client when Pi catalog contains a model without Pi auth", async () => {
  const { createPiAwareLlmClient } = await import("../src/pi/model-bridge.js");
  const codex = { id: "gpt-6.2-sol", provider: "openai-codex", api: "openai-codex-responses" as const };
  const streamSimple = vi.fn();
  const fallbackComplete = vi.fn(async () => done("fallback-ok"));
  const client = createPiAwareLlmClient(
    {
      cwd: await workspace(),
      modelRegistry: {
        find: (provider, id) => (provider === codex.provider && id === codex.id ? codex : undefined),
        hasConfiguredAuth: () => false,
        streamSimple,
      },
    },
    { complete: fallbackComplete },
  );
  const res = await client.complete({
    role: "critic",
    provider: codex.provider,
    model: codex.id,
    reasoning: "medium",
    systemPrompt: "Judge.",
    messages: [{ role: "user", content: "Compare." }],
  });
  expect(res.text).toBe("fallback-ok");
  expect(fallbackComplete).toHaveBeenCalledTimes(1);
  expect(streamSimple).not.toHaveBeenCalled();
});
