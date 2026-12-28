import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PiClassifierResultLike } from "../src/pi/intent-guard.js";
import { runEditorialCritic, runPairwiseReviewer } from "../src/roles/critic.js";
import {
  buildTasteObserverPrompt,
  classifyTasteSignal,
  consultCoach,
  filterShadowRubricForReviewer,
  filterTransferableMutations,
  generalizeRuleForPromotion,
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
  responder: (context: { state: Record<string, unknown>; questions: Record<string, unknown> }) => PiClassifierResultLike["answers"],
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

function tasteAnswers(taste: number, risk: number, tension: number): PiClassifierResultLike["answers"] {
  return {
    editorial_taste_or_framing: { type: "bool", probability: taste },
    assumption_or_altitude_risk: { type: "bool", probability: risk },
    overcorrection_tension: { type: "bool", probability: tension },
  };
}

let repoRoot: string;

beforeEach(async () => {
  repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-taste-observer-"));
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

describe("TasteObserver trigger gate, stateless extraction, and relevance filter", () => {
  it("consults with product, taste, brief, and author turns through a fresh tool-free call", async () => {
    await mkdir(path.join(repoRoot, ".proser"));
    await writeFile(path.join(repoRoot, ".proser/PRODUCT.md"), "Product cue.");
    await writeFile(path.join(repoRoot, ".proser/TASTE.md"), "Voice cue.");
    await writeFile(path.join(repoRoot, "brief.md"), "Brief cue.\n\n```ts\nrawCodeDump()\n```");
    const config = makeConfig();
    config.docs.readme = { target: "README.md", surface: "readme", plan: "brief.md" };
    const out = await consultCoach({
      repoRoot, config, question: "Which opening works?", docPath: "README.md",
      proposedPlan: "Proposed arc.", candidateSummaries: ["CLI angle", "Architecture angle"],
      recentAuthorTurns: "Author cue.",
      llm: { async complete(request) {
        expect(request.tools).toEqual([]);
        expect(request.messages).toHaveLength(1);
        expect(request.systemPrompt).toContain("Product cue.");
        expect(request.systemPrompt).toContain("Voice cue.");
        const inputs = JSON.parse(request.messages[0].content);
        expect(inputs).toMatchObject({
          question: "Which opening works?", brief: "Brief cue.", recentAuthorTurns: "Author cue.",
          proposedPlan: "Proposed arc.", candidateSummaries: ["CLI angle", "Architecture angle"],
        });
        expect(request.messages[0].content).not.toContain("rawCodeDump");
        return { text: "Lead with the runnable command.", stopReason: "stop", toolCalls: [] };
      } },
    });
    expect(out).toContain("runnable command");
  });

  it("promotes explicit additions and refinements while leaving implicit rules tentative", async () => {
    const config = makeConfig();
    async function observe(mutations: unknown[]) {
      return observeUserCritique({
        repoRoot, config, userMessage: "Never use em dashes. Keep the tone conversational.",
        llm: { async complete() {
          return { text: "", stopReason: "toolUse", toolCalls: [{ id: "alignment", name: "submit_alignment", arguments: { mutations } }] };
        } },
      });
    }
    const direct = { kind: "add", explicit: true, entry: { id: "em-dashes", title: "Em dashes", rule: "Use periods." } };
    const implicit = { kind: "add", entry: { id: "tone", title: "Tone", rule: "Prefer a conversational register." } };
    const initial = await observe([direct, implicit]);
    expect(initial.promoted).toMatchObject([{ id: "em-dashes", status: "promoted", evidenceCount: 1 }]);
    expect(initial.entries).toMatchObject([{ status: "promoted" }, { status: "hypothesis" }]);
    expect((await observe([direct])).promoted).toBeUndefined();
    const refined = await observe([{ kind: "refine", explicit: true, id: "em-dashes", rule: "Use periods or commas." }]);
    expect(refined.promoted).toMatchObject([{ id: "em-dashes", rule: "Use periods or commas." }]);
    const guide = await readFile(path.join(repoRoot, ".proser/TASTE.md"), "utf8");
    expect(guide).toBe("# Taste\n\n- **Em dashes:** Use periods or commas.\n");
    expect((await loadShadowRubric(repoRoot)).map(({ status }) => status)).toEqual(["promoted", "hypothesis"]);
  });

  it.each(["taste", "surface"] as const)("writes integrated %s additions and refinements with one call per turn", async (target) => {
    const relativeFile = target === "taste" ? "TASTE.md" : "surfaces/readme.md";
    let calls = 0;
    async function observe(kind: "add" | "refine", rule: string, integratedContent: string) {
      const directive = { title: "Reader footing", rule, target, surfaces: ["readme"] };
      const mutation = kind === "add"
        ? { kind, explicit: true, integratedContent, entry: { id: "footing", ...directive } }
        : { kind, explicit: true, integratedContent, id: "footing", ...directive };
      return observeUserCritique({
        repoRoot, config: makeConfig(), surface: "readme", userMessage: "Always " + rule,
        llm: { async complete() {
          calls++;
          return { text: "", stopReason: "toolUse", toolCalls: [{ id: "alignment", name: "submit_alignment", arguments: { mutations: [mutation] } }] };
        } },
      });
    }
    const first = "# Orientation\n\nWe give the reader a working example before explaining the mechanism.\n";
    const second = "# Orientation\n\nWe start with a working example when the reader can run it locally.\n";
    expect((await observe("add", "lead with a working example.", first)).promoted).toHaveLength(1);
    expect(await readFile(path.join(repoRoot, ".proser", relativeFile), "utf8")).toBe(first);
    expect((await observe("refine", "lead with a working example when it runs locally.", second)).promoted).toHaveLength(1);
    expect(await readFile(path.join(repoRoot, ".proser", relativeFile), "utf8")).toBe(second);
    expect(calls).toBe(2);
  });

  it.each([true, false])("refines and moves woven preferences with source cleanup=%s", async (cleanSource) => {
    const config = makeConfig();
    async function observe(mutation: unknown) {
      return observeUserCritique({
        repoRoot, config, userMessage: "Always lead with a working example.",
        llm: { async complete() {
          return { text: "", stopReason: "toolUse", toolCalls: [{ id: "alignment", name: "submit_alignment", arguments: { mutations: [mutation] } }] };
        } },
      });
    }
    const tastePath = path.join(repoRoot, ".proser/TASTE.md");
    const orientation = "# Taste\n\nWrite as a peer. Give readers proof early.\n";
    const taste = { id: "peer", title: "Peer voice", rule: "Write as a peer." };
    await observe({ kind: "add", explicit: true, entry: taste, integratedContent: orientation });
    await observe({ kind: "refine", explicit: true, id: taste.id, rule: "Speak as a peer to practitioners." });
    expect(await readFile(tastePath, "utf8")).toContain("- **Peer voice:** Speak as a peer to practitioners.");

    await observe({ kind: "add", explicit: true, entry: { id: "proof", title: "Proof", rule: "Give readers proof early." },
      integratedContent: orientation + "\n- **Peer voice:** Speak as a peer to practitioners.\n\nShow a command when it can carry the proof.\n" });
    const before = await readFile(tastePath, "utf8");
    const sourceContent = "# Taste\n\nWrite as a peer.\n\n- **Peer voice:** Speak as a peer to practitioners.\n";
    await observe({ kind: "refine", explicit: true, id: "proof", target: "review", rule: "Flag claims without proof.",
      ...(cleanSource ? { sourceContent } : {}) });
    expect(await readFile(tastePath, "utf8")).toBe(cleanSource ? sourceContent : before);
    expect(await readFile(path.join(repoRoot, ".proser/REVIEW.md"), "utf8")).toContain("- **Proof:** Flag claims without proof.");
    expect((await loadShadowRubric(repoRoot)).find(({ id }) => id === "proof")).toMatchObject({ target: "review", status: "promoted" });
  });

  it("checkpoints a successful guide write before a later promotion fails", async () => {
    const config = makeConfig();
    config.lint = { forbidEmDash: true };
    await expect(observeUserCritique({
      repoRoot, config, userMessage: "Always show proof and keep a peer voice.",
      llm: { async complete() {
        return { text: "", stopReason: "toolUse", toolCalls: [{ id: "alignment", name: "submit_alignment", arguments: { mutations: [
          { kind: "add", explicit: true, entry: { id: "proof", title: "Proof", rule: "Show proof early." } },
          { kind: "add", explicit: true, entry: { id: "voice", title: "Voice", rule: "Use a peer voice. \u2014" } },
        ] } }] };
      } },
    })).rejects.toThrow("em dash");
    expect(await readFile(path.join(repoRoot, ".proser/TASTE.md"), "utf8")).toContain("Show proof early.");
    expect((await loadShadowRubric(repoRoot)).find(({ id }) => id === "proof")?.status).toBe("promoted");
  });

  it("routes explicit writer, review, and product directives to WRITER.md, REVIEW.md, and PRODUCT.md, supports re-routing, and feeds existing guides to the Coach", async () => {
    await mkdir(path.join(repoRoot, ".proser"), { recursive: true });
    await writeFile(path.join(repoRoot, ".proser/REVIEW.md"), "# Review\n\n- **Existing check:** Flag stale flag names.\n", "utf8");
    await writeFile(path.join(repoRoot, ".proser/WRITER.md"), "# Writer\n\n- **Existing draft craft:** Vary sentence openings.\n", "utf8");
    const config = makeConfig();
    const requests: LlmRequest[] = [];
    async function observe(mutations: unknown[]) {
      return observeUserCritique({
        repoRoot,
        config,
        userMessage: "Keep the tone direct, avoid swapping 'your tables' to 'those tables', and lead with logic modeling.",
        llm: {
          async complete(request) {
            requests.push(request);
            return {
              text: "",
              stopReason: "toolUse",
              toolCalls: [{ id: "alignment", name: "submit_alignment", arguments: { mutations } }],
            };
          },
        },
      });
    }

    const first = await observe([
      {
        kind: "add",
        explicit: true,
        entry: {
          id: "distal-backrefs",
          title: "Keep direct your/this phrasing",
          rule: "Flag distal demonstratives like 'those tables' when referring back to the reader's own tables.",
          target: "review",
        },
      },
      {
        kind: "add",
        explicit: true,
        entry: {
          id: "modeling-first-lead",
          title: "Lead with expressive modeling",
          rule: "Open product overviews with the modeling capability rather than external-service pain.",
          target: "product",
        },
      },
    ]);

    expect(requests[0].messages[0].content).toContain("## Established review checks");
    expect(requests[0].messages[0].content).toContain("Flag stale flag names.");
    expect(requests[0].messages[0].content).toContain("## Established writer guidance");
    expect(requests[0].messages[0].content).toContain("Vary sentence openings.");
    expect(first.promoted).toMatchObject([
      { id: "distal-backrefs", target: "review", status: "promoted" },
      { id: "modeling-first-lead", target: "product", status: "promoted" },
    ]);

    const reviewGuide = await readFile(path.join(repoRoot, ".proser/REVIEW.md"), "utf8");
    expect(reviewGuide).toContain("- **Keep direct your/this phrasing:** Flag distal demonstratives");
    const productGuide = await readFile(path.join(repoRoot, ".proser/PRODUCT.md"), "utf8");
    expect(productGuide).toContain("- **Lead with expressive modeling:** Open product overviews");
    await expect(readFile(path.join(repoRoot, ".proser/TASTE.md"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    // Explicit writer directive routes to .proser/WRITER.md
    const writerCapture = await observe([
      {
        kind: "add",
        explicit: true,
        entry: {
          id: "connected-clause-flow",
          title: "Connect short declarative beats",
          rule: "Link adjacent sentences with clear cause-and-effect transitions rather than stacking fragments.",
          target: "writer",
        },
      },
    ]);
    expect(writerCapture.promoted).toMatchObject([
      { id: "connected-clause-flow", target: "writer", status: "promoted" },
    ]);
    const writerGuide = await readFile(path.join(repoRoot, ".proser/WRITER.md"), "utf8");
    expect(writerGuide).toContain("- **Connect short declarative beats:** Link adjacent sentences");

    // Re-routing a promoted rule via explicit refine moves it from PRODUCT.md to REVIEW.md
    const rerouted = await observe([
      {
        kind: "refine",
        explicit: true,
        id: "modeling-first-lead",
        target: "review",
        rule: "Flag leads that open with external-service pain instead of the modeling capability.",
      },
    ]);
    expect(rerouted.promoted).toMatchObject([
      { id: "modeling-first-lead", target: "review", status: "promoted" },
    ]);
    const updatedReview = await readFile(path.join(repoRoot, ".proser/REVIEW.md"), "utf8");
    expect(updatedReview).toContain("- **Lead with expressive modeling:** Flag leads that open");
    const updatedProduct = await readFile(path.join(repoRoot, ".proser/PRODUCT.md"), "utf8");
    expect(updatedProduct).not.toContain("Lead with expressive modeling");
  });

  it("routes surface-scoped directives to surfaces/<surface>.md, feeds active surface guide and configured surfaces to the Coach, and re-routes cleanly", async () => {
    await mkdir(path.join(repoRoot, ".proser", "surfaces"), { recursive: true });
    await writeFile(
      path.join(repoRoot, ".proser", "surfaces", "quickstart.md"),
      "# quickstart surface guide\n\n- **Existing surface rule:** Start with a runnable command.\n",
      "utf8",
    );
    const config = makeConfig();
    config.docs = {
      readme: { target: "README.md", surface: "readme" },
      quickstart: { target: "docs/quickstart.md", surface: "quickstart" },
      internal: { target: "docs/internal/overview.md", surface: "internal-docs" },
    };
    const requests: LlmRequest[] = [];
    async function observe(mutations: unknown[]) {
      return observeUserCritique({
        repoRoot,
        config,
        surface: "quickstart",
        docPath: "docs/quickstart.md",
        userMessage: "Keep quickstart tone direct and skip deployment caveats.",
        llm: {
          async complete(request) {
            requests.push(request);
            return {
              text: "",
              stopReason: "toolUse",
              toolCalls: [{ id: "alignment", name: "submit_alignment", arguments: { mutations } }],
            };
          },
        },
      });
    }

    const first = await observe([
      {
        kind: "add",
        explicit: true,
        entry: {
          id: "quickstart-happy-path",
          title: "Stay on the happy path",
          rule: "Defer production hardening caveats to linked deployment docs.",
          target: "surface",
          surfaces: ["quickstart"],
        },
      },
    ]);

    expect(requests[0].messages[0].content).toContain("Configured surfaces: internal-docs, quickstart, readme");
    expect(requests[0].messages[0].content).toContain("## Established surface guide (quickstart)");
    expect(requests[0].messages[0].content).toContain("Start with a runnable command.");
    expect(first.promoted).toMatchObject([
      { id: "quickstart-happy-path", target: "surface", surfaces: ["quickstart"], status: "promoted" },
    ]);

    const qsGuide = await readFile(path.join(repoRoot, ".proser/surfaces/quickstart.md"), "utf8");
    expect(qsGuide).toContain("- **Stay on the happy path:** Defer production hardening caveats");
    await expect(readFile(path.join(repoRoot, ".proser/TASTE.md"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    // Re-routing from surfaces/quickstart.md to REVIEW.md moves the rule cleanly
    const rerouted = await observe([
      {
        kind: "refine",
        explicit: true,
        id: "quickstart-happy-path",
        target: "review",
        rule: "Flag bolted-on hardening disclaimers across onboarding pages.",
      },
    ]);
    expect(rerouted.promoted).toMatchObject([
      { id: "quickstart-happy-path", target: "review", status: "promoted" },
    ]);
    expect(await readFile(path.join(repoRoot, ".proser/REVIEW.md"), "utf8"))
      .toContain("- **Stay on the happy path:** Flag bolted-on hardening disclaimers");
    expect(await readFile(path.join(repoRoot, ".proser/surfaces/quickstart.md"), "utf8"))
      .not.toContain("Stay on the happy path");
  });

  it("skips TasteObserver LLM calls on factual and logistics turns and fires on engage_coach and style IDE diffs", async () => {
    const config = makeConfig();
    const llmCalls: LlmRequest[] = [];
    const llm: LlmClient = {
      async complete(req): Promise<LlmResponse> {
        llmCalls.push(req);
        return {
          text: JSON.stringify({
            whisper: "Keep the quickstart positive and instructional; defer security hardening details to deployment docs.",
            mutations: [
              {
                kind: "add",
                entry: {
                  id: "caveat-restraint",
                  title: "Caveat restraint",
                  rule: "Keep quickstarts direct and defer hardening caveats to deployment docs.",
                },
              },
            ],
          }),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    // Classifier-backed gate: skip one_off_fact and logistics
    for (const label of ["one_off_fact", "logistics"] as const) {
      const { ctx } = makeClassifierCtx(() => tasteAnswers(0.03, 0.04, 0.02));
      const res = await observeUserCritique({
        repoRoot,
        userMessage: label === "one_off_fact" ? "Change port 8080 to 9090." : "Commit and push this.",
        surface: "readme",
        config,
        llm,
        ctx,
      });
      expect(res.skipped).toBe(true);
      expect(res.classification.choice).not.toBe("engage_coach");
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

    // Engaging taste critique fires cleanly and preserves full classifier probabilities
    const { ctx: durableCtx, classifyCalls } = makeClassifierCtx(() => tasteAnswers(0.91, 0.64, 0.05));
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
    expect(critiqueRes.classification.probabilities).toEqual({
      editorial_taste_or_framing: 0.91,
      assumption_or_altitude_risk: 0.64,
      overcorrection_tension: 0.05,
    });
    expect(classifyCalls).toHaveLength(1);
    const questions = (classifyCalls[0].context as { questions: Record<string, { type: string }> }).questions;
    expect(Object.keys(questions)).toEqual(Object.keys(tasteAnswers(0, 0, 0)));
    expect(Object.values(questions).map((question) => question.type)).toEqual(["bool", "bool", "bool"]);
    expect(llmCalls).toHaveLength(1);
    expect(llmCalls[0].role).toBe("tasteObserver");
    expect(llmCalls[0].messages).toHaveLength(1);
    expect((llmCalls[0].tools ?? []).map((t) => t.name)).toEqual(["submit_alignment"]);
    expect(critiqueRes.whisper).toContain("Keep the quickstart positive");
    expect(critiqueRes.entries).toHaveLength(1);
    expect(critiqueRes.entries[0]).toMatchObject({
      id: "caveat-restraint",
      source: "chat_critique",
      status: "hypothesis",
      evidenceCount: 1,
    });

    // Repo-local hypotheses preserve concrete verbatim quotes and contrastive examples at capture time;
    // generalization happens explicitly at promotion time via generalizeRuleForPromotion (and filterTransferableMutations remains available for cross-repo checks).
    const concreteObserverLlm: LlmClient = {
      async complete(): Promise<LlmResponse> {
        return {
          text: JSON.stringify({
            mutations: [
              {
                kind: "add",
                entry: {
                  id: "ground-headings",
                  title: "Grounded headings",
                  rule: 'Author: "avoid [...] \'one container, one bucket\' staccato sharp LLM compulsion"\nPrefer concrete technical headings over punchy slogans.\nContrast: "One container, one bucket" -> "Stateless object-storage deployment"',
                },
              },
            ],
          }),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };
    const concreteRes = await observeUserCritique({
      repoRoot,
      userMessage: 'Avoid "one container, one bucket" staccato sharp LLM compulsion.',
      surface: "readme",
      config,
      llm: concreteObserverLlm,
      ctx: durableCtx,
    });
    const storedConcrete = concreteRes.entries.find((e) => e.id === "ground-headings");
    expect(storedConcrete?.rule).toContain("one container, one bucket");
    expect(storedConcrete?.rule).toContain("Stateless object-storage deployment");

    const distilled = await generalizeRuleForPromotion({
      entry: storedConcrete!,
      config,
      llm: {
        async complete(): Promise<LlmResponse> {
          return {
            text: JSON.stringify({
              title: "Grounded technical headings",
              rule: 'Use plain engineering headings rather than staccato slogans (for example, "Zero config, zero toil" -> "Configuration defaults").',
            }),
            toolCalls: [],
            stopReason: "stop",
          };
        },
      },
    });
    expect(distilled.rule).not.toContain("bucket");
    expect(distilled.rule).toContain("Configuration defaults");

    // Direct transferability filter helper still drops project-contaminated mutations when explicitly called
    const { ctx: generalityCtx } = makeClassifierCtx((context) => {
      const mutations = (context.state.mutations as Array<{ key: string; text: string }>) ?? [];
      return Object.fromEntries(
        mutations.map((item) => [
          item.key,
          {
            type: "bool" as const,
            probability: /hono|sqlite/i.test(item.text) ? 0.05 : 0.95,
            confidence: 0.95,
          },
        ]),
      );
    });
    const keptTransferable = await filterTransferableMutations(
      [
        {
          kind: "add",
          entry: { id: "hono-routing", title: "Framework", rule: "Lead with Hono and SQLite.", source: "chat_critique" },
        },
        {
          kind: "add",
          entry: { id: "false-binary", title: "False binary", rule: "Explain mechanisms directly.", source: "chat_critique" },
        },
      ],
      config,
      generalityCtx,
    );
    expect(keptTransferable.map((m) => (m.kind === "add" ? m.entry.id : m.id))).toEqual(["false-binary"]);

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
        "--- a/.proser/state/snapshots/readme.last.md",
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

  it("refines plain-text rules across a turns 98 -> 111 -> 123 sequence without erasing earlier intent", async () => {
    const config = makeConfig();
    const observerRequests: LlmRequest[] = [];
    let step = 0;

    const llm: LlmClient = {
      async complete(req): Promise<LlmResponse> {
        observerRequests.push(req);
        step++;
        if (step === 1) {
          return {
            text: JSON.stringify({
              whisper: "Open directly on what the tool does rather than abstract framing.",
              mutations: [
                {
                  kind: "add",
                  entry: {
                    id: "opening-register",
                    title: "Opening register",
                    rule: "Open directly on what the tool does in natural prose without essay preambles.",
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
          return {
            text: JSON.stringify({
              whisper: "Keep the direct opening from earlier, but restore connected sentences instead of choppy fragments.",
              mutations: [
                {
                  kind: "refine",
                  id: "opening-register",
                  rule: "Open directly on the concrete job in connected, natural sentences: avoid essay preambles, but do not clip into staccato fragments.",
                },
              ],
            }),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        return {
          text: JSON.stringify({
            mutations: [
              { kind: "reinforce", id: "opening-register" },
              {
                kind: "note",
                id: "opening-register",
                note: "Long-form tutorials may allow one brief framing sentence before the first command.",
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
    expect(turn98.whisper).toContain("Open directly");
    expect(turn98.entries[0]).toMatchObject({
      id: "opening-register",
      title: "Opening register",
      status: "hypothesis",
      evidenceCount: 1,
    });

    const turn111 = await observeUserCritique({
      repoRoot,
      userMessage: "Now it's too choppy and staccato. Keep it direct, but write connected sentences.",
      priorDraftExcerpt: "Proser writes docs. Fast. Clean room. No bloat.",
      surface: "readme",
      config,
      llm,
    });
    expect(turn111.skipped).toBe(false);
    expect(observerRequests[1].messages).toHaveLength(1);
    expect(observerRequests[1].messages[0].content).toContain('id="opening-register"');
    expect(turn111.entries[0]).toMatchObject({
      id: "opening-register",
      status: "active",
      evidenceCount: 2,
      rule: "Open directly on the concrete job in connected, natural sentences: avoid essay preambles, but do not clip into staccato fragments.",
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
      notes: ["Long-form tutorials may allow one brief framing sentence before the first command."],
    });

    const persisted = await loadShadowRubric(repoRoot);
    expect(persisted).toEqual(turn123.entries);
  });

  it("caps Reviewer preferences to top 5-8 relevant entries while keeping Drafters blind in default mode", async () => {
    const config = makeConfig();
    const entries: ShadowRubricEntry[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `axis-${idx}`,
      title: `Axis ${idx}`,
      rule: `Balanced prose target ${idx}`,
      status: "active",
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
      expect(req.systemPrompt.match(/^- \[[^\]]+\] \*\*Axis /gm)).toHaveLength(6);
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

  it("engages on course-correction feedback, feeds latestRunContext, supports drop, and passes tentative hypotheses to Reviewer", async () => {
    const config = makeConfig();
    await saveShadowRubric(repoRoot, [
      {
        id: "too-blunt-rule",
        title: "Ultra-terse headings",
        rule: "Use one-word headings everywhere.",
        status: "hypothesis",
        source: "chat_critique",
        evidenceCount: 1,
        confidence: 0.5,
        updatedAt: "2026-12-13T00:00:00.000Z",
      },
    ]);

    const filtered = await filterShadowRubricForReviewer({
      entries: await loadShadowRubric(repoRoot),
      surface: "readme",
      opening: "# Demo",
      config,
    });
    expect(filtered.entries).toHaveLength(1);
    expect(filtered.rendered).toContain("[too-blunt-rule] (tentative)");

    const coachRequests: LlmRequest[] = [];
    const { ctx: intentCtx } = makeClassifierCtx(() => tasteAnswers(0.9, 0.05, 0.8));

    const res = await observeUserCritique({
      repoRoot,
      userMessage: "Those one-word headings feel way too cryptic; bring back descriptive headings.",
      surface: "readme",
      docPath: "README.md",
      latestRunContext:
        "Preference attribution (pairwise): [too-blunt-rule] favored Candidate 1 (shorter headings)",
      config,
      ctx: intentCtx,
      llm: {
        async complete(req): Promise<LlmResponse> {
          coachRequests.push(req);
          return {
            text: "",
            toolCalls: [{
              id: "align-drop",
              name: "submit_alignment",
              arguments: {
                whisper: "The author wants clear descriptive headings, not cryptic one-word labels.",
                mutations: [{ kind: "drop", id: "too-blunt-rule", reason: "Falsified by author pushback" }],
              },
            }],
            stopReason: "toolUse",
          };
        },
      },
    });

    expect(res.skipped).toBe(false);
    expect(res.classification.choice).toBe("engage_coach");
    expect(coachRequests).toHaveLength(1);
    expect(coachRequests[0].messages[0].content).toContain("## Latest draft run & preference attribution");
    expect(coachRequests[0].messages[0].content).toContain("[too-blunt-rule] favored Candidate 1");
    expect(res.whisper).toContain("descriptive headings");
    expect(res.entries).toHaveLength(0);
    expect(await loadShadowRubric(repoRoot)).toHaveLength(0);
  });

  it("enforces the 0.55 threshold independently across probes, skips workflow housekeeping, and keeps Coach prompt strictly observational", async () => {
    const config = makeConfig();
    const llmCalls: LlmRequest[] = [];
    const llm: LlmClient = {
      async complete(req): Promise<LlmResponse> {
        llmCalls.push(req);
        return {
          text: "",
          toolCalls: [
            {
              id: "align-obs",
              name: "submit_alignment",
              arguments: { mutations: [] },
            },
          ],
          stopReason: "toolUse",
        };
      },
    };

    // All probes below 0.55 is skipped while preserving probabilities
    const { ctx: borderlineCtx } = makeClassifierCtx(() => tasteAnswers(0.54, 0.06, 0.3));
    const skippedBorderline = await observeUserCritique({
      repoRoot,
      userMessage: "Update the internal guide plan now with the sections we agreed on.",
      surface: "guide",
      config,
      llm,
      ctx: borderlineCtx,
    });
    expect(skippedBorderline.skipped).toBe(true);
    expect(skippedBorderline.classification.probabilities).toEqual({
      editorial_taste_or_framing: 0.54,
      assumption_or_altitude_risk: 0.06,
      overcorrection_tension: 0.3,
    });
    expect(llmCalls).toHaveLength(0);

    // Heuristic fallback treats workflow/plan housekeeping as logistics
    const heuristicPlanUpdate = await classifyTasteSignal(
      { kind: "user_critique", userMessage: "Update the internal guide plan now with these sections." },
      config,
    );
    expect(heuristicPlanUpdate.choice).toBe("logistics");

    const heuristicRemove = await classifyTasteSignal(
      { kind: "user_critique", userMessage: "Can you have it removed so we can start fresh?" },
      config,
    );
    expect(heuristicRemove.choice).toBe("logistics");

    // An altitude-risk probe at the threshold engages
    const { ctx: strongEngageCtx } = makeClassifierCtx(() => tasteAnswers(0.03, 0.55, 0.04));
    const engaged = await observeUserCritique({
      repoRoot,
      userMessage: "Update the guide plan and figure out what the sections should cover.",
      surface: "guide",
      config,
      llm,
      ctx: strongEngageCtx,
    });
    expect(engaged.skipped).toBe(false);
    expect(llmCalls).toHaveLength(1);

    // Coach system prompt enforces strictly observational whispers and separates taste from brief facts
    const prompt = buildTasteObserverPrompt();
    expect(prompt).toContain("Observations ONLY, never task directives");
    expect(prompt).toContain("NEVER tell the editorial agent what action to take");
    expect(prompt).toContain("Whenever you add, refine, or reinforce a taste preference");
    expect(prompt).toContain("Distinguishing taste from document facts");
    expect(prompt).toContain("TASTE.md");
    expect(prompt).toContain("WRITER.md");
    expect(prompt).toContain(".proser/surfaces/");
    expect(prompt).toContain("would fit better in");
    expect(prompt).not.toContain("\u2014");
  });
});
