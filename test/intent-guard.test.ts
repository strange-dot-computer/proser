import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createToolCallIntentGuard, detectDirectDrivenWriting } from "../src/pi/intent-guard.js";
import type { ProserConfig } from "../src/types.js";
import { createDefaultConfig } from "../src/workspace/config.js";

function makeClassifierCtx(choice: string, confidence = 0.9) {
  const classifyCalls: Array<{ model: any; context: any }> = [];
  const ctx = {
    cwd: "/repo",
    modelRegistry: {
      find: () => undefined,
      getAvailable: () => [],
      findOfType: (_type: string, provider: string, id: string) =>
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
          answers: {
            [Object.keys(context.questions)[0]]: context.questions[choice]?.type === "bool"
              ? { type: "bool" as const, probability: confidence }
              : {
              type: "choice" as const,
              choice,
              probabilities: { [choice]: confidence },
              confidence,
            },
          },
        };
      },
      streamSimple: () => {
        throw new Error("should not call streamSimple when classifier is available");
      },
    },
  };
  return { ctx, classifyCalls };
}

describe("Proser Pi tool_call intent guard", () => {
  const config: ProserConfig = createDefaultConfig();
  it("does not bounce draft_doc on direct-driven wording, exposes detectDirectDrivenWriting, and honors an explicit steer budget", async () => {
    const guard = createToolCallIntentGuard();
    const { ctx, classifyCalls } = makeClassifierCtx("verbatim_ghostwriting");
    const dispatch = {
      toolName: "draft_doc",
      input: { direction: "Deploy in minutes. Your first service is ready.\n\nStart with an API key." },
    };
    expect(await guard.evaluate(dispatch, config, ctx)).toBeUndefined();
    expect(classifyCalls).toHaveLength(0);

    expect(
      await detectDirectDrivenWriting(dispatch.input.direction, config, ctx),
    ).toBe(true);
    expect(classifyCalls).toHaveLength(1);

    // Long steer prompts (> 1800 chars) are allowed when maxSteerChars is not configured
    const longSteer = {
      toolName: "draft_doc",
      input: { direction: "A".repeat(3500) },
    };
    expect(await guard.evaluate(longSteer, config, { cwd: "/repo" })).toBeUndefined();

    const shortBudget = { ...config, writer: { maxSteerChars: 20 } };
    expect(await guard.evaluate(dispatch, shortBudget, { cwd: "/repo" })).toMatchObject({ block: true });
  });

  it("allows native edit on .proser/ plans/guides and blocks target doc edits even when explicitly requested", async () => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-guard-edit-"));
    try {
      await mkdir(path.join(repoRoot, ".proser/plans"), { recursive: true });
      await writeFile(path.join(repoRoot, "README.md"), "# Demo\n\nOld phrase.\n");

      const guard = createToolCallIntentGuard();
      const target = { repoRoot, focusedDoc: "README.md" };

      // Plans and guides under .proser/ pass without calling the classifier
      const { ctx: draftingCtx, classifyCalls: draftingCalls } = makeClassifierCtx("editorial_drafting", 0.95);
      expect(
        await guard.evaluate(
          { toolName: "edit", input: { path: ".proser/plans/readme.plan.md", oldText: "a", newText: "b" } },
          config,
          { ...draftingCtx, cwd: repoRoot },
          target,
        ),
      ).toBeUndefined();
      expect(draftingCalls).toHaveLength(0);

      // Internal .proser/ state files and source code are always blocked
      expect(
        await guard.evaluate(
          { toolName: "edit", input: { path: ".proser/state/shadow-rubric.json", oldText: "a", newText: "b" } },
          config,
          { ...draftingCtx, cwd: repoRoot },
          { ...target, latestUserTurn: "Edit the shadow rubric directly." },
        ),
      ).toMatchObject({ block: true });
      expect(
        await guard.evaluate(
          { toolName: "edit", input: { path: "src/index.ts", oldText: "a", newText: "b" } },
          config,
          { ...draftingCtx, cwd: repoRoot },
          { ...target, latestUserTurn: "Change x to y in src/index.ts." },
        ),
      ).toMatchObject({ block: true });

      // Open-ended editorial request stays blocked on target docs
      expect(
        await guard.evaluate(
          { toolName: "edit", input: { path: "README.md", oldText: "Old phrase.", newText: "New phrase." } },
          config,
          { ...draftingCtx, cwd: repoRoot },
          { ...target, latestUserTurn: "Tighten the opening so it feels less salesy." },
        ),
      ).toMatchObject({ block: true });

      // Explicit surgical edit approved by classifier at >= 0.80 confidence passes for `edit`, never `write`
      const { ctx: surgicalCtx, classifyCalls: surgicalCalls } = makeClassifierCtx("explicit_surgical_edit", 0.92);
      expect(
        await guard.evaluate(
          { toolName: "edit", input: { path: "README.md", oldText: "Old phrase.", newText: "Exact phrase." } },
          config,
          { ...surgicalCtx, cwd: repoRoot },
          { ...target, latestUserTurn: "I provided my feedback", humanReviewContext: 'README.md: Replace "Old phrase." with "Exact phrase."' },
        ),
      ).toMatchObject({ block: true });
      expect(
        await guard.evaluate(
          { toolName: "write", input: { path: "README.md", content: "# Full overwrite" } },
          config,
          { ...surgicalCtx, cwd: repoRoot },
          { ...target, latestUserTurn: 'Replace "Old phrase." with "Exact phrase." in README.md.' },
        ),
      ).toMatchObject({ block: true });

      expect(surgicalCalls).toHaveLength(0);

      // Low-confidence surgical approval (< 0.80) stays blocked
      const { ctx: lowConfCtx } = makeClassifierCtx("explicit_surgical_edit", 0.72);
      expect(
        await guard.evaluate(
          { toolName: "edit", input: { path: "README.md", oldText: "Old phrase.", newText: "Exact phrase." } },
          config,
          { ...lowConfCtx, cwd: repoRoot },
          { ...target, latestUserTurn: "Tweak the wording slightly." },
        ),
      ).toMatchObject({ block: true });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });


  it("fast-passes explored options and nudges unexplored prose once using conversation context", async () => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-patch-guard-"));
    try {
      const folder = path.join(repoRoot, ".proser/state/explorations/readme");
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, "sample.json"), JSON.stringify({ id: "sample", doc: "README.md", ranked: [{ rank: 1, text: "Use a similar split for this document." }] }));
      await writeFile(path.join(repoRoot, "README.md"), "# Demo\n\nOriginal block text.\n");
      const { ctx, classifyCalls } = makeClassifierCtx("single_option_rubber_stamp");
      const guard = createToolCallIntentGuard();
      const target = { repoRoot, focusedDoc: "README.md", recentConversation: "Assistant: Rewrite this passage. User: yes" };
      const call = (toolName: string, ops: unknown[]) => guard.evaluate({ toolName, input: { ops } }, config, { ...ctx, cwd: repoRoot }, target);
      expect(await call("patch_doc", [{ op: "replace", target: "1", explore_ref: "explore:sample:1", with_text: "Use a similar approach for this document." }])).toBeUndefined();
      expect(classifyCalls).toHaveLength(0);
      const ops = [{ op: "replace", target: "1.1", with_text: "A completely rewritten passage with a different structure." }];
      expect(await call("patch_doc", ops)).toMatchObject({ block: true });
      expect(JSON.stringify(classifyCalls)).toContain(target.recentConversation);
      expect(classifyCalls[0].context.state.excerpts).toEqual([{ originalText: "Original block text.", proposedText: ops[0].with_text }]);
      expect(await call("patch_doc", ops)).toBeUndefined();
      expect(await call("assemble_draft", ops)).toMatchObject({ block: true });
      expect(await call("assemble_draft", ops)).toBeUndefined();
      const mechanical = makeClassifierCtx("mechanical_or_user_dictated");
      expect(await guard.evaluate({ toolName: "patch_doc", input: { ops } }, config, mechanical.ctx, target)).toBeUndefined();
    } finally { await rm(repoRoot, { recursive: true, force: true }); }
  });

  it("bounds explored seam changes and aggregate candidate bridges", async () => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-patch-boundaries-"));
    try {
      const folder = path.join(repoRoot, ".proser/state/explorations/readme");
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, "short.json"), JSON.stringify({ id: "short", doc: "README.md", ranked: [{ rank: 1, text: "Deploy locally." }] }));
      const { ctx, classifyCalls } = makeClassifierCtx("open_ended_drafting");
      const guard = createToolCallIntentGuard();
      const target = { repoRoot, focusedDoc: "README.md" };
      const call = (toolName: string, input: object) => guard.evaluate({ toolName, input }, config, { ...ctx, cwd: repoRoot }, target);
      expect(await call("patch_doc", { ops: [{ op: "replace", target: "1", explore_ref: "explore:short:1", with_text: "DEPLOY locally!" }] })).toBeUndefined();
      expect(classifyCalls).toHaveLength(0);
      expect(await call("patch_doc", { ops: [{ op: "replace", target: "1", explore_ref: "explore:short:1", with_text: "Deploy globally." }] })).toMatchObject({ block: true });
      await writeFile(path.join(folder, "long.json"), JSON.stringify({ id: "long", doc: "README.md", ranked: [{ rank: 1, text: "Use this simple tool for local situations only." }] }));
      expect(await call("patch_doc", { ops: [{ op: "replace", target: "1", explore_ref: "explore:long:1", with_text: "Use this simple tool for extraordinarily-long-unrelated situations only." }] })).toMatchObject({ block: true });
      expect(await call("assemble_draft", { pick: ["1:1", { text: "In practice" }, "2:2", { text: "For example" }, "1:3"] })).toBeUndefined();
      expect(await call("assemble_draft", { pick: ["1:1", { text: "First fragment" }, { text: "Second fragment" }, { text: "Third fragment", op: "delete" }] })).toMatchObject({ block: true });
      expect(await call("assemble_draft", { pick: [{ text: "A short draft" }] })).toMatchObject({ block: true });
      expect(await call("assemble_draft", { base: "1", pick: [{ text: "A short draft" }] })).toMatchObject({ block: true });
      expect(await call("assemble_draft", { pick: ["1:1", { text: "one two three four five" }, { text: "six seven eight nine" }] })).toMatchObject({ block: true });
      expect(await call("assemble_draft", { pick: ["1:1", { text: "A full sentence.", with_text: "and" }] })).toMatchObject({ block: true });
      expect(await call("assemble_draft", { pick: ["1:1", { text: "# Heading" }] })).toMatchObject({ block: true });
    } finally { await rm(repoRoot, { recursive: true, force: true }); }
  });

  it("allows configured plans and guides without allowing targets or internal state", async () => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-config-guard-"));
    try {
      const guard = createToolCallIntentGuard();
      const configured = createDefaultConfig();
      configured.docs = { readme: { target: "README.md", surface: "readme", plan: "docs/brief.md" }, bad: { target: "target.md", surface: "guide", plan: "target.md" } };
      configured.guides = { product: "docs/product.md", taste: "docs/taste.md", surfaces: { guide: ["docs/guide.md", ".proser/state/arbitrary/deep.md"] } };
      await mkdir(path.join(repoRoot, ".proser"));
      await writeFile(path.join(repoRoot, ".proser/CURATOR.md"), "# Legacy Editorial guide");
      const check = (file: string, toolName = "edit") => guard.evaluate({ toolName, input: { path: file } }, configured, { cwd: repoRoot }, { repoRoot });
      for (const file of [
        ".proser/config.json",
        ".proser/EDITORIAL.md",
        ".proser/CURATOR.md",
        ".proser/PRODUCT.md",
        ".proser/PLANS.md",
        ".proser/WRITER.md",
        ".proser/REVIEW.md",
        "docs/product.md",
        "docs/brief.md",
        "docs/taste.md",
        "docs/guide.md",
      ]) {
        expect(await check(file)).toBeUndefined();
        expect(await check(file, "write")).toBeUndefined();
      }
      for (const file of [
        "README.md",
        "target.md",
        ".proser/state",
        ".proser/state/arbitrary/deep.md",
        ".proser/state/state.json",
        ".proser/state/shadow-rubric.json",
        ".proser/state/shadow-rubric.md",
        ".proser/state/coach-log.jsonl",
        ".proser/state/runs/readme/review.json",
        ".proser/state/snapshots/readme.md",
        ".proser/state/locks/config.json.lock",
        ".proser/state/facts/readme.json",
      ]) {
        expect(await check(file), file).toMatchObject({ block: true });
        expect(await check(file, "write"), file).toMatchObject({ block: true });
      }
      expect((await check("docs/unbound.md"))?.reason).toContain("configure_doc");
    } finally { await rm(repoRoot, { recursive: true, force: true }); }
  });

  it("classifies changes to locked invariants of the focused plan and allows an intentional retry", async () => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-guard-"));
    try {
      await mkdir(path.join(repoRoot, ".proser/plans"), { recursive: true });
      await writeFile(path.join(repoRoot, ".proser/plans/readme.plan.md"),
        "## Locked invariants\n- Reader: API integrators\n\n## Active angle\n- Lead with setup\n");
      const guard = createToolCallIntentGuard();
      const { ctx, classifyCalls } = makeClassifierCtx("contradicts_locked_invariants");
      const update = (content: string) => ({ toolName: "write_plan", input: { content } });
      const unchanged = update("## Locked invariants\n- Reader: API integrators\n\n## Active angle\n- Lead with setup");
      const changed = update("## Locked invariants\n- Reader: sales managers\n\n## Active angle\n- Lead with latency");
      const target = { repoRoot, focusedDoc: "README.md" };

      expect(await guard.evaluate(unchanged, config, ctx, target)).toBeUndefined();
      expect(await guard.evaluate(changed, config, ctx, target)).toMatchObject({ block: true });
      expect(await guard.evaluate(changed, config, ctx, target)).toBeUndefined();
      expect(classifyCalls).toHaveLength(1);
      expect(classifyCalls[0].context.state).toMatchObject({
        previousLockedInvariants: expect.stringContaining("API integrators"),
        proposedPlan: expect.stringContaining("sales managers"),
      });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it("fast-paths proser_* tools, native search tools, and direct file reads without invoking classifier", async () => {
    const guard = createToolCallIntentGuard();
    const { ctx, classifyCalls } = makeClassifierCtx("mutating_code_or_git");

    expect(
      await guard.evaluate({ toolName: "read_doc", input: { doc: "README.md" } }, config, ctx),
    ).toBeUndefined();
    expect(
      await guard.evaluate({ toolName: "explore_wording", input: { goal: "Tighten tagline" } }, config, ctx),
    ).toBeUndefined();
    expect(
      await guard.evaluate({ toolName: "find", input: { pattern: "*.md" } }, config, ctx),
    ).toBeUndefined();
    expect(
      await guard.evaluate({ toolName: "grep", input: { pattern: "proser" } }, config, ctx),
    ).toBeUndefined();
    expect(
      await guard.evaluate({ toolName: "read", input: { path: "docs/specs/architecture.md" } }, config, ctx),
    ).toBeUndefined();
    expect(
      await guard.evaluate({ toolName: "read", input: { path: "src/engine/revise.ts" } }, config, ctx),
    ).toBeUndefined();
    expect(classifyCalls).toHaveLength(0);
  });

  it("allows safe_orientation bash commands immediately via Jev classifier", async () => {
    const guard = createToolCallIntentGuard();
    const { ctx, classifyCalls } = makeClassifierCtx("safe_orientation", 0.94);

    const res = await guard.evaluate(
      { toolName: "bash", input: { command: "git worktree list && git status --short" } },
      config,
      ctx,
    );
    expect(res).toBeUndefined();
    expect(classifyCalls).toHaveLength(1);
    expect(classifyCalls[0].model.id).toBe("jev-1.14");
  });

  it("hard-blocks direct_prose_write even on repeated attempts", async () => {
    const guard = createToolCallIntentGuard();
    const { ctx } = makeClassifierCtx("direct_prose_write", 0.92);

    const first = await guard.evaluate(
      { toolName: "bash", input: { command: "sed -i 's/old/new/' README.md" } },
      config,
      ctx,
    );
    expect(first?.block).toBe(true);
    expect(first?.reason).toContain("draft_doc");

    const second = await guard.evaluate(
      { toolName: "bash", input: { command: "sed -i 's/old/new/' README.md" } },
      config,
      ctx,
    );
    expect(second?.block).toBe(true);
  });

  it("soft-nudges mutating_code_or_git once, then allows intentional retry", async () => {
    const guard = createToolCallIntentGuard();
    const gitMut = makeClassifierCtx("mutating_code_or_git", 0.85);
    const firstGit = await guard.evaluate(
      { toolName: "bash", input: { command: "git commit -m 'update docs'" } },
      config,
      gitMut.ctx,
    );
    expect(firstGit?.block).toBe(true);
    expect(firstGit?.reason).toContain("coding_agent");

    const retryGit = await guard.evaluate(
      { toolName: "bash", input: { command: "git commit -m 'update docs'" } },
      config,
      gitMut.ctx,
    );
    expect(retryGit).toBeUndefined();
  });

  it("falls back to an available fast chat model (flash-lite) when no classifier model is configured", async () => {
    const guard = createToolCallIntentGuard();
    let calledModelId = "";
    const ctx = {
      cwd: "/repo",
      modelRegistry: {
        find: () => undefined,
        getAvailable: () => [
          {
            provider: "google-ai-ultra",
            id: "gemini-3.5-flash-lite",
            api: "google-generative-ai" as const,
            reasoning: true,
          },
        ],
        getAvailableOfType: async () => [],
        streamSimple: (model: any) => {
          calledModelId = model.id;
          return {
            async result() {
              return {
                role: "assistant" as const,
                content: [
                  {
                    type: "text" as const,
                    text: '{"intent":"direct_prose_write","confidence":0.95}',
                  },
                ],
                api: "google-generative-ai" as const,
                provider: "google-ai-ultra",
                model: "gemini-3.5-flash-lite",
                usage: {
                  input: 10,
                  output: 10,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 20,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "stop" as const,
                timestamp: Date.now(),
              };
            },
          };
        },
      },
    };

    const res = await guard.evaluate(
      { toolName: "bash", input: { command: "node -e \"fs.writeFileSync('README.md', 'x')\"" } },
      config,
      ctx,
    );
    expect(calledModelId).toBe("gemini-3.5-flash-lite");
    expect(res?.block).toBe(true);
    expect(res?.reason).toContain("draft_doc");
  });

  it("fails open when no classifier or fast model is available, while still blocking unmistakable shell prose redirects", async () => {
    const guard = createToolCallIntentGuard();
    const emptyCtx = { cwd: "/repo" };

    expect(
      await guard.evaluate({ toolName: "bash", input: { command: "git log -n 5 --oneline" } }, config, emptyCtx),
    ).toBeUndefined();

    const proseWrite = await guard.evaluate(
      { toolName: "bash", input: { command: "cat <<'EOF' > README.md\n# Hi\nEOF" } },
      config,
      emptyCtx,
    );
    expect(proseWrite?.block).toBe(true);
    expect(proseWrite?.reason).toContain("draft_doc");
  });

  it("tracks parallel patch_doc nudges independently across retries", async () => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-patch-parallel-"));
    try {
      await writeFile(path.join(repoRoot, "README.md"), "# Demo\n\nFirst paragraph.\n\nSecond paragraph.\n");
      const { ctx } = makeClassifierCtx("open_ended_drafting");
      const guard = createToolCallIntentGuard();
      const target = { repoRoot, focusedDoc: "README.md" };
      const callA = { toolName: "patch_doc", input: { ops: [{ op: "replace", target: "1.1", with_text: "Rewritten first paragraph with new angle." }] } };
      const callB = { toolName: "patch_doc", input: { ops: [{ op: "replace", target: "1.2", with_text: "Rewritten second paragraph with new angle." }] } };

      expect(await guard.evaluate(callA, config, { ...ctx, cwd: repoRoot }, target)).toMatchObject({ block: true });
      expect(await guard.evaluate(callB, config, { ...ctx, cwd: repoRoot }, target)).toMatchObject({ block: true });
      // Both retries must pass independently without clobbering each other's keys.
      expect(await guard.evaluate(callA, config, { ...ctx, cwd: repoRoot }, target)).toBeUndefined();
      expect(await guard.evaluate(callB, config, { ...ctx, cwd: repoRoot }, target)).toBeUndefined();
      // Repeating a third time after retry clears the key re-arms the nudge.
      expect(await guard.evaluate(callA, config, { ...ctx, cwd: repoRoot }, target)).toMatchObject({ block: true });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it("fails open on patch_doc when no classifier is available and invokes onDegraded when a configured classifier fails or is unavailable", async () => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-patch-failopen-"));
    try {
      await writeFile(path.join(repoRoot, "README.md"), "# Demo\n\nOriginal sentence.\n");
      const guard = createToolCallIntentGuard();
      const patchCall = {
        toolName: "patch_doc",
        input: { ops: [{ op: "replace", target: "1.1", with_text: "Updated wording for the opening." }] },
      };

      // No classifier/fast model available -> fails open without blocking or degrading.
      const noModelWarnings: string[] = [];
      expect(
        await guard.evaluate(
          patchCall,
          config,
          { cwd: repoRoot },
          { repoRoot, focusedDoc: "README.md", onDegraded: (msg) => noModelWarnings.push(msg) },
        ),
      ).toBeUndefined();
      expect(noModelWarnings).toHaveLength(0);

      // Explicitly configured classifier unavailable -> fails open and invokes onDegraded even if an unrelated flash-lite model exists.
      const configuredUnavailable: ProserConfig = {
        ...config,
        intentGuard: { provider: "custom-prov", model: "missing-classifier" },
      };
      const unavailableWarnings: string[] = [];
      expect(
        await guard.evaluate(
          patchCall,
          configuredUnavailable,
          {
            cwd: repoRoot,
            modelRegistry: {
              find: () => undefined,
              getAvailable: () => [
                {
                  provider: "google-ai-ultra",
                  id: "gemini-3.5-flash-lite",
                  api: "google-generative-ai" as const,
                  reasoning: true,
                },
              ],
              streamSimple: () => {
                throw new Error("should not silently fall back to unconfigured flash-lite");
              },
            },
          },
          { repoRoot, focusedDoc: "README.md", onDegraded: (msg) => unavailableWarnings.push(msg) },
        ),
      ).toBeUndefined();
      expect(unavailableWarnings).toHaveLength(1);
      expect(unavailableWarnings[0]).toContain("custom-prov/missing-classifier");

      // Chat fallback with non-stop stopReason or invalid intent -> fails open and invokes onDegraded.
      const badChatConfig: ProserConfig = {
        ...config,
        intentGuard: { provider: "google-ai-ultra", model: "gemini-3.5-flash-lite" },
      };
      const badChatWarnings: string[] = [];
      const badChatModel = {
        provider: "google-ai-ultra",
        id: "gemini-3.5-flash-lite",
        api: "google-generative-ai" as const,
      };
      for (const reply of [
        { stopReason: "error" as const, text: '{"intent":"open_ended_drafting"}' },
        { stopReason: "stop" as const, text: '{"intent":"unexpected_label"}' },
      ]) {
        expect(
          await guard.evaluate(
            patchCall,
            badChatConfig,
            {
              cwd: repoRoot,
              modelRegistry: {
                find: (provider, id) => (provider === badChatModel.provider && id === badChatModel.id ? badChatModel : undefined),
                getAvailable: () => [badChatModel],
                streamSimple: () => ({
                  result: async () => ({
                    role: "assistant" as const,
                    content: [{ type: "text" as const, text: reply.text }],
                    api: "google-generative-ai" as const,
                    provider: badChatModel.provider,
                    model: badChatModel.id,
                    usage: {
                      input: 0,
                      output: 0,
                      cacheRead: 0,
                      cacheWrite: 0,
                      totalTokens: 0,
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                    stopReason: reply.stopReason,
                    timestamp: Date.now(),
                  }),
                }),
              },
            },
            { repoRoot, focusedDoc: "README.md", onDegraded: (msg) => badChatWarnings.push(msg) },
          ),
        ).toBeUndefined();
      }
      expect(badChatWarnings).toHaveLength(2);
      expect(badChatWarnings[0]).toContain("stopReason=error");
      expect(badChatWarnings[1]).toContain("invalid intent");

      // Classifier call throws -> fails open and invokes onDegraded.
      const errorWarnings: string[] = [];
      expect(
        await guard.evaluate(
          patchCall,
          configuredUnavailable,
          {
            cwd: repoRoot,
            modelRegistry: {
              find: () => undefined,
              getAvailable: () => [],
              findOfType: (_type, provider, id) => ({ type: "classifier", provider, id, api: "typesafe-system-one" }),
              classify: async () => {
                throw new Error("classifier boom");
              },
              streamSimple: () => {
                throw new Error("should not run");
              },
            },
          },
          { repoRoot, focusedDoc: "README.md", onDegraded: (msg) => errorWarnings.push(msg) },
        ),
      ).toBeUndefined();
      expect(errorWarnings).toHaveLength(1);
      expect(errorWarnings[0]).toContain("classifier boom");
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});
