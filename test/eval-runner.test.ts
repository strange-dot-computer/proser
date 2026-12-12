import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadEvalFixtures } from "../src/eval/fixtures.js";
import type { CalibrationPair } from "../src/eval/types.js";
import type { LlmClient } from "../src/types.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const judges = [
  { provider: "anthropic", model: "claude-test" },
  { provider: "openai", model: "gpt-test" },
];

const pair: CalibrationPair = {
  id: "pair", repo: "verdict", docPath: "guide.md", surface: "guide",
  split: "holdout", quoteHash: "hash", rejectedExcerpt: "Bad", acceptedExcerpt: "Good",
  userCritiqueVerbatim: "Do not show this", failureTags: ["preamble"],
  generalizability: "durable_taste",
};

function verdict(margin: string) {
  return {
    text: JSON.stringify({
      margin, rationale: "Editorial judgment",
      pillars: { altitude: margin, voice_anti_slop: margin, grounding: margin, concision: margin },
      criteria: {},
    }),
    toolCalls: [], stopReason: "stop",
  };
}

it("filters the generating family and cancels a fixed preference for slot A", async () => {
  const { judgePairwise } = await import("../src/eval/judge.js");
  const requests: string[] = [];
  const result = await judgePairwise({
    draftA: "Short", draftB: "Longer draft", surface: "guide", judges,
    generatorModels: [judges[1]],
    llm: { async complete(request) { requests.push(request.provider); return verdict("A+"); } },
  });
  expect(requests).toEqual(["anthropic", "anthropic"]);
  expect(result).toMatchObject({ winner: "tie", positionSwappedAgreement: false, wordCounts: { A: 1, B: 2 } });
});

it("retries once when a judge returns malformed JSON with unescaped quotes", async () => {
  const { judgePairwise } = await import("../src/eval/judge.js");
  let calls = 0;
  const result = await judgePairwise({
    draftA: "Bad", draftB: "Good", surface: "guide", judges: [judges[0]],
    llm: {
      async complete(request) {
        calls++;
        if (calls === 1) {
          return { text: '{"margin":"B+","rationale":"Quotes "inside" break JSON"}', toolCalls: [], stopReason: "stop" };
        }
        const first = JSON.parse(request.messages[0].content as string).A.draft;
        return verdict(first === "Good" ? "A+" : "B+");
      },
    },
  });
  expect(calls).toBe(3);
  expect(result).toMatchObject({ winner: "B", positionSwappedAgreement: true });
});

it("scores only holdout pairs and reports the blind spot without showing critique to judges", async () => {
  const { calibrateJudge } = await import("../src/eval/judge.js");
  let calls = 0;
  const llm: LlmClient = {
    async complete(request) {
      const payload = request.messages[0].content as string;
      expect(payload).not.toContain(pair.userCritiqueVerbatim);
      const first = JSON.parse(payload).A.draft;
      calls++;
      return verdict(first === "Good" || first === "Wrong" ? "A+" : "B+");
    },
  };
  const report = await calibrateJudge({ judges, llm, pairs: [
    pair,
    { ...pair, id: "miss", rejectedExcerpt: "Wrong", acceptedExcerpt: "Right", failureTags: ["cadence"] },
    { ...pair, id: "dev", split: "dev" },
    { ...pair, id: "project", generalizability: "project_specific" },
    { ...pair, id: "fact", generalizability: "one_off_fact" },
  ] });
  expect(calls).toBe(8);
  expect(report).toMatchObject({
    agreementPercent: 50, positionConsistencyPercent: 100, passed: false,
    recallByFailureTag: { preamble: 100, cadence: 0 },
    misclassified: [{ pairId: "miss", failureTags: ["cadence"], winner: "A" }],
  });
});

it("replays both tracks, stops before an over-budget dispatch, and reuses completed fork/fresh work", async () => {
  const { runEvalMatrix } = await import("../src/eval/runner.js");
  const { calibrateJudge } = await import("../src/eval/judge.js");
  const { createDefaultConfig } = await import("../src/workspace/config.js");
  const root = await mkdtemp(path.join(os.tmpdir(), "proser-eval-test-"));
  roots.push(root);
  const [starter] = await loadEvalFixtures("evals/fixtures", { track: "B" });
  const critique = { ...starter.trackB!.critiqueTurns[0], tensionAxis: undefined, turnDepthBucket: undefined };
  const fixture = {
    ...starter, tracks: ["A", "B"] as const, dynamicCriteria: [],
    trackB: { ...starter.trackB!, critiqueTurns: [
      { ...critique, turn: 5 }, { ...critique, turn: 8 }, { ...critique, turn: 13 },
    ] },
  };
  let calls = 0;
  const llm: LlmClient = { async complete(request) {
    calls++;
    const first = JSON.parse(request.messages[0].content as string).A.draft;
    return verdict(first === "Good" || first === "Fork" ? "A+" : "B+");
  } };
  const calibration = await calibrateJudge({ judges, llm, pairs: [pair] });
  const turns: Array<[string, number]> = [];
  const options: Parameters<typeof runEvalMatrix>[0] = {
    repoRoot: root, config: createDefaultConfig(), fixtures: [{ ...fixture, tracks: [...fixture.tracks] }],
    variants: ["v3_fork_fresh_pairwise"], judges, llm, calibration,
    executors: { v3_fork_fresh_pairwise: {
      cacheKey: "test",
      async execute({ track, turn }) {
        turns.push([track, turn]);
        return { markdown: "Fork", generatorModels: [], forkFresh: { fork: "Fork", fresh: "Fresh" } };
      },
    } },
  };
  const before = calls;
  expect((await runEvalMatrix({ ...options, maxTokens: 0 })).budgetExhausted).toBe(true);
  expect(calls).toBe(before);
  const result = await runEvalMatrix(options);
  expect(turns).toEqual([["A", 0], ["B", 5], ["B", 8], ["B", 13]]);
  expect(result.metrics.forkVsFresh).toMatchObject({ early: { fork: 1 }, mid: { fork: 1 }, late: { fork: 1 } });
  const after = calls;
  const resumed = await runEvalMatrix(options);
  expect(resumed.metrics.forkVsFresh).toEqual(result.metrics.forkVsFresh);
  expect(resumed.tokens).toMatchObject({ uncachedTokens: 0, cachedTokens: result.tokens.uncachedTokens });
  expect(calls).toBe(after);
  expect(turns).toHaveLength(4);
});

it("maps randomized labels back to judge decisions and excludes skipped reviews", async () => {
  const { summarizeBlindReviews } = await import("../src/eval/blind-review.js");
  const result = summarizeBlindReviews([
    { battleId: "1", swapped: true, human: "A", judge: "B", note: "Directer lead" },
    { battleId: "2", swapped: false, human: "tie", judge: "tie", note: "" },
    { battleId: "3", swapped: false, human: "skip", judge: "A", note: "" },
    { battleId: "4", swapped: true, human: "B", judge: "B", note: "" },
  ]);
  expect(result).toEqual({ reviewed: 3, agreements: 2, agreementPercent: 200 / 3 });
});

it("resumes a partially funded judge swap without charging the completed ordering again", async () => {
  const { createEvalBudget, EvalBudgetExhausted } = await import("../src/eval/runner.js");
  const { judgePairwise } = await import("../src/eval/judge.js");
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "proser-eval-budget-"));
  roots.push(cacheDir);
  let calls = 0;
  let firstReservation = 0;
  const options = { judges: [judges[0]], surface: "guide", draftA: "One", draftB: "Two" };
  const llm: LlmClient = {
    async complete(request) {
      calls++;
      const reservation = Buffer.byteLength(JSON.stringify(request)) + 256 + request.maxTokens!;
      if (calls === 1) firstReservation = reservation;
      return verdict(JSON.parse(request.messages[0].content as string).A.draft === "One" ? "A+" : "B+");
    },
  };
  const trial = createEvalBudget(llm);
  await trial.forStage(cacheDir, "measure").run((client) => judgePairwise({ ...options, llm: client }));
  calls = 0;
  const partial = createEvalBudget(llm, firstReservation);
  await expect(partial.forStage(cacheDir, "resume").run((client) => judgePairwise({ ...options, llm: client })))
    .rejects.toBeInstanceOf(EvalBudgetExhausted);
  expect(calls).toBe(1);
  const resumed = createEvalBudget(llm, firstReservation);
  const result = await resumed.forStage(cacheDir, "resume").run((client) => judgePairwise({ ...options, llm: client }));
  expect(result.value.winner).toBe("A");
  expect(calls).toBe(2);
  expect(resumed.cost).toMatchObject({ requests: 1, cacheHits: 1 });
});

it("reconciles reservedTokens down to reported provider usage", async () => {
  const { createEvalBudget } = await import("../src/eval/runner.js");
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "proser-eval-reconcile-"));
  roots.push(cacheDir);
  const llm: LlmClient = {
    async complete() {
      return { ...verdict("A+"), usage: { input: 350, output: 150, totalTokens: 500 } };
    },
  };
  const budget = createEvalBudget(llm, 10_000);
  await budget.forStage(cacheDir, "reconcile").run((client) =>
    client.complete({
      role: "critic", provider: "openai", model: "gpt-test", reasoning: "low",
      systemPrompt: "x".repeat(4000), maxTokens: 1600,
      messages: [{ role: "user", content: "Compare." }],
    }));
  expect(budget.cost).toMatchObject({ reservedTokens: 500, uncachedTokens: 500, requests: 1 });
});

it("continues the v0.2 Writer session across critiques while the compressed Reviewer uses fresh drafts", async () => {
  const { runEvalMatrix } = await import("../src/eval/runner.js");
  const { calibrateJudge } = await import("../src/eval/judge.js");
  const { createDefaultConfig } = await import("../src/workspace/config.js");
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-eval-builtins-"));
  roots.push(repoRoot);
  const [starter] = await loadEvalFixtures("evals/fixtures", { track: "B" });
  const [first, second] = starter.trackB!.critiqueTurns;
  const fixture = { ...starter, dynamicCriteria: [], trackB: { ...starter.trackB!, critiqueTurns: [first, second] } };
  const judge = judges[0];
  const writerRequests: number[] = [];
  const reviewerRequests: number[] = [];
  const llm: LlmClient = { async complete(request) {
    if (request.provider === judge.provider) {
      const a = JSON.parse(request.messages[0].content as string).A.draft;
      return verdict(a === "Good" ? "A+" : a === "Bad" ? "B+" : "tie");
    }
    if (request.role === "critic") {
      reviewerRequests.push(request.messages.length);
      return { ...verdict("tie"), text: JSON.stringify({ status: "pass", findings: [] }) };
    }
    expect(request.tools).toEqual([]);
    writerRequests.push(request.messages.length);
    return { ...verdict("tie"), text: "# Test\n\nA complete draft." };
  } };
  const calibration = await calibrateJudge({ pairs: [pair], judges: [judge], llm });
  const config = createDefaultConfig();
  config.defaults = judges[1];
  const result = await runEvalMatrix({ repoRoot, config, fixtures: [fixture], track: "B", judges: [judge], llm, calibration, maxTokens: 1_000_000 });
  expect(result.candidates).toHaveLength(6);
  expect(writerRequests).toEqual([1, 1, 1, 1, 3, 1]);
  expect(reviewerRequests).toEqual([1, 1]);
  expect(result.battles).toHaveLength(6);
});

it("keeps the calibration gate strict by default and honors allowUncalibrated with cross-family enforcement", async () => {
  const { runEvalMatrix } = await import("../src/eval/runner.js");
  const { createDefaultConfig } = await import("../src/workspace/config.js");
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-eval-uncal-"));
  roots.push(repoRoot);
  const [starter] = await loadEvalFixtures("evals/fixtures", { track: "A" });
  const fixture = { ...starter, dynamicCriteria: [] };
  const config = createDefaultConfig();
  config.defaults = judges[1];
  const llm: LlmClient = { async complete(request) {
    if (request.provider === judges[0].provider) return verdict("A+");
    return { text: "# Draft\n\nComplete.", toolCalls: [], stopReason: "stop" };
  } };
  const base = {
    repoRoot, config, fixtures: [fixture], track: "A" as const,
    variants: ["v0_raw_model" as const], judges: [judges[0]], llm,
    maxTokens: 500_000,
  };
  await expect(runEvalMatrix(base)).rejects.toThrow(/85%/);
  const allowed = await runEvalMatrix({ ...base, allowUncalibrated: true });
  expect(allowed.candidates).toHaveLength(1);
  await expect(runEvalMatrix({ ...base, judges: [judges[1]], allowUncalibrated: true }))
    .rejects.toThrow(/outside the generating model families/i);
});
