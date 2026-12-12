import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createToolCallIntentGuard } from "../src/pi/intent-guard.js";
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
            [Object.keys(context.questions)[0]]: {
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
  it("nudges once on classifier-detected draft prose and honors the deterministic steer budget", async () => {
    const guard = createToolCallIntentGuard();
    const { ctx, classifyCalls } = makeClassifierCtx("verbatim_ghostwriting");
    const dispatch = {
      toolName: "proser_dispatch_writer",
      input: { steer_prompt: "Deploy in minutes. Your first service is ready.\n\nStart with an API key." },
    };
    expect(await guard.evaluate(dispatch, config, ctx)).toMatchObject({ block: true });
    expect(await guard.evaluate(dispatch, config, ctx)).toBeUndefined();
    const shortBudget = { ...config, writer: { maxSteerChars: 20 } };
    expect(await guard.evaluate(dispatch, shortBudget, { cwd: "/repo" })).toMatchObject({ block: true });
    expect(classifyCalls).toHaveLength(1);
  });


  it("classifies changes to locked invariants of the focused plan and allows an intentional retry", async () => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-guard-"));
    try {
      await mkdir(path.join(repoRoot, ".proser/plans"), { recursive: true });
      await writeFile(path.join(repoRoot, ".proser/plans/readme.plan.md"),
        "## Locked invariants\n- Reader: API integrators\n\n## Active angle\n- Lead with setup\n");
      const guard = createToolCallIntentGuard();
      const { ctx, classifyCalls } = makeClassifierCtx("contradicts_locked_invariants");
      const update = (content: string) => ({ toolName: "proser_write_plan", input: { content } });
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

  it("fast-paths proser_* tools, native search tools, and markdown reads without invoking classifier", async () => {
    const guard = createToolCallIntentGuard();
    const { ctx, classifyCalls } = makeClassifierCtx("deep_code_audit");

    expect(
      await guard.evaluate({ toolName: "proser_read_doc", input: { doc: "README.md" } }, config, ctx),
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
    expect(first?.reason).toContain("proser_dispatch_writer");

    const second = await guard.evaluate(
      { toolName: "bash", input: { command: "sed -i 's/old/new/' README.md" } },
      config,
      ctx,
    );
    expect(second?.block).toBe(true);
  });

  it("soft-nudges deep_code_audit and mutating_code_or_git once, then allows intentional retry", async () => {
    const guard = createToolCallIntentGuard();
    const audit = makeClassifierCtx("deep_code_audit", 0.88);

    const firstAudit = await guard.evaluate(
      { toolName: "read", input: { path: "src/engine/revise.ts" } },
      config,
      audit.ctx,
    );
    expect(firstAudit?.block).toBe(true);
    expect(firstAudit?.reason).toContain("proser_delegate_paseo");

    // Retrying the exact same call goes through without deadlocking agency
    const retryAudit = await guard.evaluate(
      { toolName: "read", input: { path: "src/engine/revise.ts" } },
      config,
      audit.ctx,
    );
    expect(retryAudit).toBeUndefined();

    const gitMut = makeClassifierCtx("mutating_code_or_git", 0.85);
    const firstGit = await guard.evaluate(
      { toolName: "bash", input: { command: "git commit -m 'update docs'" } },
      config,
      gitMut.ctx,
    );
    expect(firstGit?.block).toBe(true);
    expect(firstGit?.reason).toContain('access: "write"');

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
    expect(res?.reason).toContain("proser_dispatch_writer");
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
    expect(proseWrite?.reason).toContain("proser_dispatch_writer");
  });
});
