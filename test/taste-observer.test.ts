import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runEditorialCritic, runPairwiseReviewer } from "../src/roles/critic.js";
import {
  classifyTasteSignal,
  filterShadowRubricForReviewer,
  observeManualIdeDiff,
  observeUserCritique,
} from "../src/roles/taste-observer.js";
import { runZeroContextWriter } from "../src/roles/writer.js";
import type { LlmClient, LlmRequest, LlmResponse, ProserConfig, ShadowRubricEntry } from "../src/types.js";
import { createDefaultConfig } from "../src/workspace/config.js";
import { loadShadowRubric, saveShadowRubric } from "../src/workspace/shadow-rubric.js";

function makeConfig(): ProserConfig {
  return {
    ...createDefaultConfig(),
    defaults: { provider: "mock", model: "mock-model" },
  };
}

function makeClassifierCtx(
  responder: (context: { state: Record<string, unknown>; questions: Record<string, unknown> }) => Record<
    string,
    { type: "choice"; choice: string; probabilities?: Record<string, number>; confidence?: number }
  >,
) {
  const classifyCalls: Array<{ model: { id: string; provider: string }; context: unknown }> = [];
  const ctx = {
    cwd: "/repo",
    modelRegistry: {
      find: () => undefined,
      getAvailable: () => [],
      findOfType: (_type: "classifier", provider: string, id: string) =>
        provider === "opencode" && id === "jev-1.14"
          ? { type: "classifier" as const, provider, id, api: "typesafe-system-one" }
          : undefined,
      getAvailableOfType: async () => [
        { type: "classifier" as const, provider: "opencode", id: "jev-1.14", api: "typesafe-system-one" },
      ],
      classify: async (model: any, context: any) => {
        classifyCalls.push({ model, context });
        return {
          stopReason: "stop" as const,
          answers: responder(context),
        };
      },
      streamSimple: () => {
        throw new Error("should not call streamSimple when classifier is available");
      },
    },
  };
  return { ctx, classifyCalls };
}

let repoRoot: string;

beforeEach(async () => {
  repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-taste-observer-"));
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

describe("TasteObserver trigger gate, stateless extraction, and relevance filter", () => {
  it("skips TasteObserver LLM calls on factual, logistics, and brainstorm turns and fires on durable taste and style IDE diffs", async () => {
    const config = makeConfig();
    const llmCalls: LlmRequest[] = [];
    const llm: LlmClient = {
      async complete(req): Promise<LlmResponse> {
        llmCalls.push(req);
        return {
          text: JSON.stringify({
            mutations: [
              {
                kind: "add_hypothesis",
                entry: {
                  id: "caveat-restraint",
                  axis: "Caveat restraint",
                  highPoleRejected: "Defensive disclaimers bolted onto quickstarts",
                  targetSweetSpot: "Keep quickstarts direct and defer hardening caveats to deployment docs.",
                },
              },
            ],
          }),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    // Classifier-backed gate: skip one_off_fact, logistics, brainstorm
    for (const label of ["one_off_fact", "logistics", "brainstorm"] as const) {
      const { ctx } = makeClassifierCtx(() => ({
        taste_signal: { type: "choice", choice: label, probabilities: { [label]: 0.92 }, confidence: 0.92 },
      }));
      const res = await observeUserCritique({
        repoRoot,
        userMessage: label === "one_off_fact" ? "Change port 8080 to 9090." : label === "logistics" ? "Commit and push this." : "What do you think about splitting this?",
        surface: "readme",
        config,
        llm,
        ctx,
      });
      expect(res.skipped).toBe(true);
      expect(res.classification.choice).toBe(label);
    }
    expect(llmCalls).toHaveLength(0);

    // Heuristic fallback without modelRegistry also skips logistics/factual turns
    const heuristicFact = await classifyTasteSignal(
      { kind: "user_critique", userMessage: "Fix typo in line 12 and change port 8080 to 9090." },
      config,
    );
    expect(heuristicFact.choice).toBe("one_off_fact");
    expect(heuristicFact.source).toBe("heuristic_fallback");

    const heuristicLogistics = await classifyTasteSignal(
      { kind: "user_critique", userMessage: "commit these changes" },
      config,
    );
    expect(heuristicLogistics.choice).toBe("logistics");

    // Durable taste critique fires cleanly
    const { ctx: durableCtx, classifyCalls } = makeClassifierCtx(() => ({
      taste_signal: { type: "choice", choice: "durable_taste", probabilities: { durable_taste: 0.91 }, confidence: 0.91 },
    }));
    const critiqueRes = await observeUserCritique({
      repoRoot,
      userMessage: "Drop the bolted-on security disclaimer in the quickstart; link to deployment instead.",
      priorDraftExcerpt: "## Quickstart\n\nNote: this example disables auth and should only be used on trusted networks.",
      surface: "quickstart",
      docPath: "docs/getting-started.md",
      config,
      llm,
      ctx: durableCtx,
    });
    expect(critiqueRes.skipped).toBe(false);
    expect(classifyCalls).toHaveLength(2);
    expect(llmCalls).toHaveLength(1);
    expect(llmCalls[0].role).toBe("tasteObserver");
    expect(llmCalls[0].messages).toHaveLength(1);
    expect((llmCalls[0].tools ?? []).map((t) => t.name)).toEqual(["submit_taste_updates"]);
    expect(critiqueRes.entries).toHaveLength(1);
    expect(critiqueRes.entries[0]).toMatchObject({
      id: "caveat-restraint",
      source: "chat_critique",
      status: "hypothesis",
      evidenceCount: 1,
    });

    // Post-extraction decision-model generality gate drops project-contaminated mutations
    // while keeping transferable craft rules (including quoted universal patterns) and skipping reinforce.
    const { ctx: generalityCtx, classifyCalls: generalityCalls } = makeClassifierCtx((context) => {
      if ("taste_signal" in context.questions) {
        return { taste_signal: { type: "choice", choice: "durable_taste", probabilities: { durable_taste: 0.94 }, confidence: 0.94 } };
      }
      const mutations = (context.state.mutations as Array<{ key: string; text: string }>) ?? [];
      return Object.fromEntries(
        mutations.map((item) => [
          item.key,
          {
            type: "choice" as const,
            choice: /hono|sqlite/i.test(item.text) ? "project_contaminated" : "transferable_craft",
            probabilities: { project_contaminated: /hono|sqlite/i.test(item.text) ? 0.95 : 0.05, transferable_craft: /hono|sqlite/i.test(item.text) ? 0.05 : 0.95 },
            confidence: 0.95,
          },
        ]),
      );
    });
    const mixedObserverLlm: LlmClient = {
      async complete(): Promise<LlmResponse> {
        return {
          text: JSON.stringify({
            mutations: [
              {
                kind: "add_hypothesis",
                entry: {
                  id: "hono-routing",
                  axis: "Framework routing",
                  highPoleRejected: "Generic fetch wrappers instead of Hono and SQLite helpers",
                  targetSweetSpot: "Always lead with Hono router examples over raw fetch handlers.",
                },
              },
              {
                kind: "add_hypothesis",
                entry: {
                  id: "false-binary-rhetoric",
                  axis: "False binary framing",
                  highPoleRejected: 'Synthetic antithesis templates like "not just X, it is Y"',
                  targetSweetSpot: "Explain the concrete mechanism directly instead of rhetorical contrasts.",
                },
              },
            ],
          }),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };
    const filteredRes = await observeUserCritique({
      repoRoot,
      userMessage: "Use Hono instead of raw fetch, and stop using 'not just X, it is Y' phrasing.",
      surface: "readme",
      config,
      llm: mixedObserverLlm,
      ctx: generalityCtx,
    });
    expect(filteredRes.mutations.map((m) => (m.kind === "add_hypothesis" ? m.entry.id : m.id))).toEqual([
      "false-binary-rhetoric",
    ]);
    expect(filteredRes.entries.some((e) => e.id === "hono-routing")).toBe(false);
    expect(filteredRes.entries.some((e) => e.id === "false-binary-rhetoric")).toBe(true);
    expect(generalityCalls).toHaveLength(2);

    // Style-changing manual IDE diff fires and reinforces (reinforce bypasses generality check)
    const reinforceLlm: LlmClient = {
      async complete(req): Promise<LlmResponse> {
        llmCalls.push(req);
        return {
          text: JSON.stringify({
            mutations: [{ kind: "reinforce", id: "caveat-restraint" }],
          }),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };
    const diffRes = await observeManualIdeDiff({
      repoRoot,
      unifiedDiff: [
        "--- a/.proser/snapshots/readme.last.md",
        "+++ b/README.md",
        "@@ -3,4 +3,2 @@",
        "-Note: this example disables authentication for local development only.",
        "-Do not expose this port to an untrusted network.",
        "+Start the server locally with `proser start`.",
      ].join("\n"),
      surface: "readme",
      docPath: "README.md",
      config,
      llm: reinforceLlm,
      ctx: durableCtx,
    });
    expect(diffRes.skipped).toBe(false);
    expect(diffRes.entries[0]).toMatchObject({
      id: "caveat-restraint",
      status: "active",
      evidenceCount: 2,
    });
  });

  it("converges monotonically across a turns 98 -> 111 -> 123 sequence via narrow_axis without flipping poles", async () => {
    const config = makeConfig();
    const observerRequests: LlmRequest[] = [];
    let step = 0;

    const llm: LlmClient = {
      async complete(req): Promise<LlmResponse> {
        observerRequests.push(req);
        step++;
        if (step === 1) {
          // Turn 98: author rejects essayistic throat-clearing preamble
          return {
            text: JSON.stringify({
              mutations: [
                {
                  kind: "add_hypothesis",
                  entry: {
                    id: "opening-register",
                    axis: "Opening register",
                    highPoleRejected: "Throat-clearing essay preamble before naming the tool",
                    targetSweetSpot: "Open directly on what the tool does in natural prose.",
                    surfaces: ["readme"],
                  },
                },
              ],
            }),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        if (step === 2) {
          // Turn 111: after over-correction, author rejects clipped staccato fragments -> narrow_axis
          return {
            text: JSON.stringify({
              mutations: [
                {
                  kind: "narrow_axis",
                  id: "opening-register",
                  pole: "low",
                  rejected: "Clipped staccato sentence fragments",
                  targetSweetSpot: "Open directly on the concrete job in connected, natural sentences without essay preamble or clipped fragments.",
                },
              ],
            }),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        // Turn 123: author confirms connected direct opening + notes tutorial exception
        return {
          text: JSON.stringify({
            mutations: [
              { kind: "reinforce", id: "opening-register" },
              {
                kind: "flag_conflict",
                id: "opening-register",
                reason: "Long-form tutorials may allow one brief framing sentence before the first command.",
              },
            ],
          }),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const turn98 = await observeUserCritique({
      repoRoot,
      userMessage: "This opening reads like an essay preamble. Cut the throat-clearing and get straight to what it does.",
      priorDraftExcerpt: "In modern software engineering, managing documentation across fast-moving teams has always been challenging...",
      surface: "readme",
      config,
      llm,
    });
    expect(turn98.skipped).toBe(false);
    expect(turn98.entries[0]).toMatchObject({
      id: "opening-register",
      status: "hypothesis",
      evidenceCount: 1,
      highPoleRejected: "Throat-clearing essay preamble before naming the tool",
    });
    expect(turn98.entries[0].lowPoleRejected).toBeUndefined();

    const turn111 = await observeUserCritique({
      repoRoot,
      userMessage: "Now it's too choppy and staccato. Keep it direct, but write connected sentences.",
      priorDraftExcerpt: "Proser writes docs. Fast. Clean room. No bloat.",
      surface: "readme",
      config,
      llm,
    });
    expect(turn111.skipped).toBe(false);
    // Stateless window: Turn 111 sees the updated ledger from Turn 98, not full chat history
    expect(observerRequests[1].messages).toHaveLength(1);
    expect(observerRequests[1].messages[0].content).toContain('id="opening-register"');
    expect(observerRequests[1].messages[0].content).toContain("highPoleRejected: Throat-clearing essay preamble");
    expect(turn111.entries[0]).toMatchObject({
      id: "opening-register",
      status: "active",
      evidenceCount: 2,
      lowPoleRejected: "Clipped staccato sentence fragments",
      highPoleRejected: "Throat-clearing essay preamble before naming the tool",
      targetSweetSpot: "Open directly on the concrete job in connected, natural sentences without essay preamble or clipped fragments.",
    });

    const turn123 = await observeUserCritique({
      repoRoot,
      userMessage: "Yes, this opening cadence hits the right balance for the README, though tutorials can keep a brief framing line.",
      priorDraftExcerpt: "Proser separates editorial planning from prose drafting so documentation stays crisp without coding-agent boilerplate.",
      surface: "readme",
      config,
      llm,
    });
    expect(turn123.skipped).toBe(false);
    expect(turn123.entries[0]).toMatchObject({
      id: "opening-register",
      status: "active",
      evidenceCount: 3,
      lowPoleRejected: "Clipped staccato sentence fragments",
      highPoleRejected: "Throat-clearing essay preamble before naming the tool",
      conflicts: ["Long-form tutorials may allow one brief framing sentence before the first command."],
    });

    // Persisted ledger matches final monotonic state
    const persisted = await loadShadowRubric(repoRoot);
    expect(persisted).toEqual(turn123.entries);
  });

  it("caps Reviewer Shadow Rubric to top 5-8 relevant entries while keeping Drafters blind in default mode", async () => {
    const config = makeConfig();
    const entries: ShadowRubricEntry[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `axis-${idx}`,
      axis: `Axis ${idx}`,
      status: "active",
      lowPoleRejected: `Too terse ${idx}`,
      highPoleRejected: `Too verbose ${idx}`,
      targetSweetSpot: `Balanced prose target ${idx}`,
      source: "chat_critique",
      evidenceCount: idx < 6 ? 2 : 4,
      confidence: idx < 6 ? 2 / 3 : 4 / 5,
      surfaces: idx < 4 ? ["readme"] : idx < 8 ? ["tutorial"] : undefined,
      updatedAt: `2026-12-13T00:${String(idx).padStart(2, "0")}:00.000Z`,
    }));
    await saveShadowRubric(repoRoot, entries);

    // Fallback relevance filter (no classifier): prioritizes readme + general + higher evidenceCount, capped at 8
    const fallbackFiltered = await filterShadowRubricForReviewer({
      entries,
      surface: "readme",
      opening: "# Demo\n\nBalanced prose target 0.",
      config,
    });
    expect(fallbackFiltered.usedClassifier).toBe(false);
    expect(fallbackFiltered.entries).toHaveLength(8);
    expect(fallbackFiltered.entries.map((e) => e.id)).toContain("axis-0");
    expect(fallbackFiltered.entries.map((e) => e.id)).toContain("axis-11");

    // Classifier-backed relevance filter: respects classifier high/low scores and honors maxEntries=6
    const { ctx } = makeClassifierCtx((context) => {
      const answers: Record<string, { type: "choice"; choice: string; probabilities: Record<string, number> }> = {};
      for (const qId of Object.keys(context.questions)) {
        const isPreferred = qId === "axis-1" || qId === "axis-2" || qId === "axis-9";
        answers[qId] = {
          type: "choice",
          choice: isPreferred ? "high" : "low",
          probabilities: isPreferred ? { high: 0.95, medium: 0.04, low: 0.01 } : { high: 0.05, medium: 0.1, low: 0.85 },
        };
      }
      return answers;
    });
    const classifiedFiltered = await filterShadowRubricForReviewer({
      entries,
      surface: "readme",
      opening: "# Demo\n\nQuick overview.",
      config,
      ctx,
      maxEntries: 6,
    });
    expect(classifiedFiltered.usedClassifier).toBe(true);
    expect(classifiedFiltered.entries).toHaveLength(6);
    expect(classifiedFiltered.entries.slice(0, 3).map((e) => e.id).sort()).toEqual(["axis-1", "axis-2", "axis-9"]);

    // Verify Reviewer receives ONLY the filtered entries while Writer receives NONE in default mode
    await writeFile(path.join(repoRoot, "README.md"), "# Demo\n\nQuick overview.\n", "utf8");
    const reviewerRequests: LlmRequest[] = [];
    const criticLlm: LlmClient = {
      async complete(req): Promise<LlmResponse> {
        reviewerRequests.push(req);
        if (req.systemPrompt.includes("DRAFT A")) {
          return {
            text: JSON.stringify({
              margin: "A+",
              pillars: { altitude: "A+", voice_anti_slop: "A+", grounding: "tie", concision: "tie" },
              rationale: "Draft A is tighter.",
              remainingDefects: [],
            }),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        return {
          text: JSON.stringify({
            status: "pass",
            pillars: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
            summary: "Clean draft.",
            findings: [],
          }),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    await runEditorialCritic({
      repoRoot,
      docConfig: { target: "README.md", surface: "readme" },
      config,
      llm: criticLlm,
      shadowRubric: classifiedFiltered.rendered,
    });
    await runPairwiseReviewer({
      repoRoot,
      docConfig: { target: "README.md", surface: "readme" },
      config,
      llm: criticLlm,
      draftA: "# Demo\n\nQuick overview.\n",
      draftB: "# Demo\n\nLonger overview.\n",
      shadowRubric: classifiedFiltered.rendered,
    });
    for (const req of reviewerRequests) {
      expect(req.systemPrompt).toContain("Balanced prose target 1");
      expect(req.systemPrompt.match(/^- \*\*Axis /gm)).toHaveLength(6);
    }

    const writerRequests: LlmRequest[] = [];
    await runZeroContextWriter({
      repoRoot,
      docSlug: "readme",
      docConfig: { target: "README.md", surface: "readme" },
      config,
      lifecycle: "fresh_doc",
      steerPrompt: "Tighten the opening.",
      llm: {
        async complete(req): Promise<LlmResponse> {
          writerRequests.push(req);
          return { text: "# Demo\n\nCrisp overview.\n", toolCalls: [], stopReason: "stop" };
        },
      },
    });
    expect(JSON.stringify(writerRequests[0])).not.toContain("Balanced prose target");
    expect(JSON.stringify(writerRequests[0])).not.toContain("SHADOW RUBRIC");
  });
});
