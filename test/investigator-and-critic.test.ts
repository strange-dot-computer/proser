import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { critiqueDocument } from "../src/engine/revise.js";
import { runInvestigator, type CommandExecutor } from "../src/roles/investigator.js";
import type { LlmClient, LlmRequest, LlmResponse } from "../src/types.js";
import { initWorkspace, loadConfig, saveConfig } from "../src/workspace/config.js";
import { loadFactCards } from "../src/workspace/state.js";

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "proser-inv-critic-"));
  tempDirs.push(dir);
  await initWorkspace(dir, {
    targetDoc: "README.md",
    surface: "readme",
    provider: "opencode",
    model: "gemini-4-neon",
  });
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("pluggable coding-agent investigator (Paseo & command)", () => {
  it("delegates read-only codebase investigation to paseo run with structured output schema and persists fact card", async () => {
    const repo = await makeTempRepo();
    const cfg = await loadConfig(repo);
    cfg.investigator = {
      type: "paseo",
      paseo: {
        provider: "codex/gpt-5.4",
        mode: "plan",
        waitTimeout: "2m",
        workspace: "wks_demo",
      },
    };
    await saveConfig(repo, cfg);

    let capturedCmd = "";
    let capturedArgs: string[] = [];
    const fakeExec: CommandExecutor = async (cmd, args) => {
      capturedCmd = cmd;
      capturedArgs = args;
      return {
        stdout: JSON.stringify({
          id: "auth-mode-none",
          question: "Does AUTH_MODE=none disable tokens?",
          answer: "Yes, AUTH_MODE=none starts without TOKENS.",
          userFacingSnippet: "docker run -e AUTH_MODE=none ...",
          provenance: ["src/server.ts"],
        }),
        stderr: "",
      };
    };

    const card = await runInvestigator({
      repoRoot: repo,
      docSlug: "readme",
      question: "Does AUTH_MODE=none disable tokens?",
      config: cfg,
      scan: null,
      exec: fakeExec,
    });

    expect(capturedCmd).toBe("paseo");
    expect(capturedArgs[0]).toBe("run");
    expect(capturedArgs).toContain("--cwd");
    expect(capturedArgs).toContain(repo);
    expect(capturedArgs).toContain("--provider");
    expect(capturedArgs).toContain("codex/gpt-5.4");
    expect(capturedArgs).toContain("--mode");
    expect(capturedArgs).toContain("plan");
    expect(capturedArgs).toContain("--workspace");
    expect(capturedArgs).toContain("wks_demo");
    expect(capturedArgs).toContain("--wait-timeout");
    expect(capturedArgs).toContain("2m");
    expect(capturedArgs).toContain("--output-schema");
    expect(capturedArgs).toContain("--json");

    expect(card.id).toBe("auth-mode-none");
    expect(card.answer).toContain("AUTH_MODE=none");
    const saved = await loadFactCards(repo, "readme");
    expect(saved).toHaveLength(1);
    expect(saved[0].provenance).toEqual(["src/server.ts"]);
  });

  it("supports custom command investigator templates", async () => {
    const repo = await makeTempRepo();
    const cfg = await loadConfig(repo);
    cfg.investigator = {
      type: "command",
      command: ["my-agent", "--read-only", "{prompt}"],
    };
    await saveConfig(repo, cfg);

    let capturedCmd = "";
    let capturedArgs: string[] = [];
    const fakeExec: CommandExecutor = async (cmd, args) => {
      capturedCmd = cmd;
      capturedArgs = args;
      return {
        stdout: "Default port is 8080 in src/server.ts.",
        stderr: "",
      };
    };

    const card = await runInvestigator({
      repoRoot: repo,
      docSlug: "readme",
      question: "What is the default port?",
      config: cfg,
      scan: null,
      exec: fakeExec,
    });

    expect(capturedCmd).toBe("my-agent");
    expect(capturedArgs[0]).toBe("--read-only");
    expect(capturedArgs[1]).toContain("What is the default port?");
    expect(card.answer).toContain("Default port is 8080");
  });
});

describe("3rd-party editorial critic", () => {
  it("sees <doc>.md + TASTE.md + REVIEW.md while staying blind to <doc>.plan.md, and caps findings at 3", async () => {
    const repo = await makeTempRepo();
    await writeFile(path.join(repo, "README.md"), "# Demo\n\n## Features\n\n- Great tool.\n", "utf8");
    await writeFile(path.join(repo, "TASTE.md"), "TASTE_SIGNAL: plain peer voice.", "utf8");
    await writeFile(path.join(repo, "REVIEW.md"), "REVIEW_SIGNAL: catch safe renames.", "utf8");
    await writeFile(
      path.join(repo, ".proser/plans/readme.plan.md"),
      "SECRET_PLAN_ONLY_TOKEN\n",
      "utf8",
    );

    let capturedReq: LlmRequest | null = null;
    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        capturedReq = req;
        return {
          text: JSON.stringify({
            status: "critique",
            summary: "Generic heading and thin bullets.",
            findings: [
              { category: "structure", detail: "Finding 1", suggestion: "Fix 1" },
              { category: "framing", detail: "Finding 2", suggestion: "Fix 2" },
              { category: "caveat", detail: "Finding 3", suggestion: "Fix 3" },
              { category: "voice", detail: "Finding 4 should be capped", suggestion: "Fix 4" },
            ],
          }),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const result = await critiqueDocument({
      repoRoot: repo,
      doc: "README.md",
      llm: fakeLlm,
    });

    expect(capturedReq).not.toBeNull();
    expect(capturedReq!.role).toBe("critic");
    expect(capturedReq!.tools ?? []).toHaveLength(0);
    expect(capturedReq!.systemPrompt).toContain("TASTE_SIGNAL");
    expect(capturedReq!.systemPrompt).toContain("REVIEW_SIGNAL");
    expect(capturedReq!.systemPrompt).not.toContain("SECRET_PLAN_ONLY_TOKEN");
    expect(capturedReq!.messages[0].content).not.toContain("SECRET_PLAN_ONLY_TOKEN");
    expect(result.status).toBe("critique");
    expect(result.findings).toHaveLength(3);
  });
});
