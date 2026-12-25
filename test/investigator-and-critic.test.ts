import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { critiqueDocument } from "../src/engine/revise.js";
import { runEditorialCritic, runPairwiseReviewer } from "../src/roles/critic.js";
import { runInvestigator, runPaseoDelegation, runPiDelegation, type CommandExecutor } from "../src/roles/investigator.js";
import type {
  LlmClient,
  LlmRequest,
  LlmResponse,
  ProseTelemetryReport,
  SlopTriageScores,
} from "../src/types.js";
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

describe("pluggable coding-agent investigator", () => {
  it("delivers stdin EOF to a standalone delegate", async () => {
    const repo = await makeTempRepo();
    const config = await loadConfig(repo);
    const script = `
      const timeout = setTimeout(() => {
        console.error("Delegate did not receive stdin EOF");
        process.exit(1);
      }, 2000);
      process.stdin.once("end", () => {
        clearTimeout(timeout);
        console.log("Reached EOF");
      });
      process.stdin.resume();
    `;
    config.subagents = {
      type: "command",
      command: [process.execPath, "-e", script, "--", "{question}"],
    };

    const card = await runInvestigator({
      repoRoot: repo, docSlug: "readme", question: "Check stdin", config, scan: null,
    });

    expect(card.answer).toBe("Reached EOF");
  });

  it("delegates read-only exploration to Paseo and persists its Markdown", async () => {
    const repo = await makeTempRepo();
    const cfg = await loadConfig(repo);
    cfg.subagents = {
      type: "paseo",
      provider: "codex/gpt-5.4",
      waitTimeout: "2m",
      workspace: "wks_demo",
      exploration: { mode: "plan" },
    };
    await saveConfig(repo, cfg);

    let workspaceCwd = path.dirname(repo);
    let capturedCmd = "";
    let capturedArgs: string[] = [];
    const fakeExec: CommandExecutor = async (cmd, args) => {
      if (cmd === "git") return { stdout: "feat/docs", stderr: "" };
      if (args[0] === "workspace") {
        return { stdout: JSON.stringify([{ workspaceId: "wks_demo", cwd: workspaceCwd }]), stderr: "" };
      }
      capturedCmd = cmd;
      capturedArgs = args;
      return {
        stdout: JSON.stringify({ agentId: "agent", status: "completed", output: "**Yes.** AUTH_MODE=none starts without TOKENS." }),
        stderr: "",
      };
    };

    const investigate = () => runInvestigator({
      repoRoot: repo,
      docSlug: "readme",
      question: "Does AUTH_MODE=none disable tokens?",
      config: cfg,
      scan: null,
      exec: fakeExec,
    });
    await expect(investigate()).rejects.toThrow("does not match the active workspace");
    expect(capturedCmd).toBe("");
    workspaceCwd = repo;
    const card = await investigate();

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
    expect(capturedArgs).not.toContain("--output-schema");
    expect(capturedArgs).toContain("--json");

    expect(card.id).toBe("does-auth-mode-none-disable-tokens");
    expect(card.answer).toContain("AUTH_MODE=none");
    const saved = await loadFactCards(repo, "readme");
    expect(saved).toHaveLength(1);
    expect(saved[0].answer).toBe("**Yes.** AUTH_MODE=none starts without TOKENS.");
  });

  it("discovers and caches a coding provider and recovers the final reply from Paseo logs", async () => {
    const repo = await makeTempRepo();
    const reply = "Listens on 8080. See `src/server.ts`.";
    const calls: string[][] = [];
    const exec: CommandExecutor = async (command, args, { cwd }) => {
      expect(cwd).toBe(repo);
      if (command === "git") return { stdout: "feat/docs\n", stderr: "" };
      calls.push(args);
      switch (args[0]) {
        case "provider":
          return { stderr: "", stdout: JSON.stringify([
            { provider: "proser", enabled: "Enabled", status: "available" },
            { provider: "pi", enabled: "Enabled", status: "available" },
            { provider: "codex", enabled: "Disabled", status: "available" },
            { provider: "claude", enabled: "Enabled", status: "available" },
          ]) };
        case "run":
          return { stderr: "", stdout: JSON.stringify({ agentId: "agent-1", status: "completed" }) };
        case "logs":
          return { stderr: "", stdout: JSON.stringify({ items: [
            { type: "assistant_message", text: "I'll inspect the server." },
            { type: "tool_call", text: "shell output" },
            { type: "assistant_message", text: reply },
            { type: "reasoning", text: "internal discussion" },
          ] }) };
        default:
          throw new Error(`Unexpected command: ${args.join(" ")}`);
      }
    };

    const config = await loadConfig(repo);
    config.subagents = { type: "paseo", host: "example.test:7777" };
    const card = await runInvestigator({
      repoRoot: repo, docSlug: "readme", question: "Default port?", config, scan: null, exec,
    });
    const delegation = await runPaseoDelegation({
      repoRoot: repo, question: "Default port?", paseoConfig: config.subagents, exec,
    });
    expect(card.answer).toBe(reply);
    expect(delegation.rawOutput).toBe(reply);
    expect(calls.filter(([cmd]) => cmd === "provider")).toHaveLength(1);
    expect(calls[1]).toContain("--cwd");
    expect(calls[1]).toContain(repo);
    expect(calls[1]).toContain("claude");
    expect(calls[1].at(-1)).toContain(`[workspace: ${repo} @ feat/docs]`);
    expect(calls[2]).toEqual(["logs", "agent-1", "--json", "--filter", "assistant_message", "--host", "example.test:7777"]);
  });

  it("runs regular Pi and extracts only the final assistant text from exploration events", async () => {
    const repo = await makeTempRepo();
    const config = await loadConfig(repo);
    config.subagents = { type: "pi", provider: "anthropic", model: "default", exploration: { model: "sonnet", thinking: "low" } };
    const prompt = "How does startup work?\nWhich environment variables change it?";
    const stdout = [
      { type: "session", id: "standalone" },
      { type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Looking." }] } },
      { type: "tool_execution_start", toolName: "read", toolCallId: "1", args: { path: "./server.ts" } },
      { type: "tool_execution_end", toolName: "read", toolCallId: "1", isError: false },
      { type: "message_end", message: { role: "toolResult", content: "Raw source" } },
      { type: "agent_end", messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "Private" },
        { type: "text", text: "## Startup\n\nUses `PORT`." }] }] },
    ].map((event) => JSON.stringify(event)).join("\n");
    const card = await runInvestigator({
      repoRoot: repo, docSlug: "readme", question: prompt, config, scan: null,
      async exec(command, args, { cwd }) {
        expect(command).toBe("pi");
        expect(cwd).toBe(repo);
        expect(args.slice(0, 4)).toEqual(["--print", "--no-session", "--mode", "json"]);
        expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual(["--tools", "read,grep,find,ls"]);
        expect(args[args.indexOf("--exclude-tools") + 1]).toContain("mcp__*");
        expect(args).toEqual(expect.arrayContaining(["--provider", "anthropic", "--model", "sonnet", "--thinking", "low"]));
        for (const flag of ["--no-extensions", "--no-skills", "--no-context-files", "--no-mcp", "-e"]) expect(args).not.toContain(flag);
        expect(args.at(-1)).toContain(prompt);
        return { stdout, stderr: "" };
      },
    });
    expect(card).toMatchObject({ question: prompt, answer: "## Startup\n\nUses `PORT`.", provenance: ["server.ts"] });
    expect(await loadFactCards(repo, "readme")).toEqual([card]);
  });

  it.each([
    ['{"type":"result","output":{"role":"assistant","content":[{"type":"text","text":"**Done.**"}]}}', "**Done.**"],
    ["**Done.**", "**Done.**"],
    ['{"answer":"This is part of the reply"}', '{"answer":"This is part of the reply"}'],
  ])("keeps plain write replies and unwraps Pi envelopes", async (stdout, expected) => {
    const result = await runPiDelegation({
      repoRoot: await makeTempRepo(), prompt: "Run tests.", access: "write",
      async exec(command, args) {
        expect(command).toBe("pi");
        expect(args).toEqual(["--print", "--no-session", "--mode", "json", "--", expect.stringContaining("Run tests.")]);
        return { stdout, stderr: "" };
      },
    });
    expect(result.rawOutput).toBe(expected);
  });

  it("falls back to a built-in Markdown explorer only when Pi is missing and tracks successful reads", async () => {
    const repo = await makeTempRepo();
    const config = await loadConfig(repo);
    config.subagents = { exploration: { type: "pi" } };
    await writeFile(path.join(repo, "server.ts"), "export const port = 8080;\n");
    let calls = 0;
    const params = {
      repoRoot: repo, docSlug: "readme", question: "Default port?", config, scan: null,
      llm: { async complete(request: LlmRequest): Promise<LlmResponse> {
        expect(request.tools?.map(({ name }) => name)).toEqual(["read_file", "glob_files", "grep_files"]);
        if (calls++ === 0) return {
          text: "", stopReason: "toolUse", toolCalls: [
            { name: "read_file", id: "read", arguments: { path: "./server.ts" } },
            { name: "read_file", id: "missing", arguments: { path: "missing.ts" } },
          ],
        };
        expect(request.messages.find((message) => message.role === "toolResult")?.content).toContain("port = 8080");
        return { text: "**Default:** 8080.", toolCalls: [], stopReason: "stop" };
      } },
    };
    const card = await runInvestigator({ ...params, async exec() {
      throw Object.assign(new Error("spawn pi ENOENT"), { code: "ENOENT" });
    } });
    expect(card).toMatchObject({ id: "default-port", answer: "**Default:** 8080.", provenance: ["server.ts"] });
    expect(await loadFactCards(repo, "readme")).toEqual([card]);
    await expect(runInvestigator({ ...params, async exec() { throw new Error("Pi authentication failed"); } }))
      .rejects.toThrow("Pi authentication failed");
    expect(calls).toBe(2);
  });

  it("supports custom command investigator templates", async () => {
    const repo = await makeTempRepo();
    const cfg = await loadConfig(repo);
    cfg.subagents = {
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

describe("skeptical blind Reviewer (single-draft gate & pairwise selector)", () => {
  const sampleTelemetry: ProseTelemetryReport = {
    wordCount: 42,
    paragraphWordCounts: [28, 14],
    maxParagraphWords: 28,
    sentenceLengthStdDev: 2.1,
    contractionRatio: 0,
    repeatedOpeners: [{ opener: "Demo", count: 3, lines: [3, 5, 7] }],
    advisoryFlags: [
      {
        kind: "formal-logic-verb",
        line: 3,
        excerpt: "Demo leverages modern abstractions.",
        message: "Prefer concrete verbs over formal filler.",
      },
    ],
  };

  const sampleSlopTriage: SlopTriageScores = {
    scores: {
      essay_preamble: 0.82,
      false_binary: 0.12,
      ste_staccato: 0.45,
      jargon_before_payoff: 0.08,
      bolted_on_caveat: 0.64,
    },
    flaggedParagraphs: [
      {
        paragraphIndex: 0,
        labels: { essay_preamble: 0.82 },
        excerpt: "In today's fast-paced world, Demo leverages modern abstractions.",
      },
    ],
  };

  it("consumes doc + Plan + Surface/Taste/Review + Shadow Rubric + Telemetry/SlopTriage while staying blind to chat history, scores 4 pillars, and caps findings at 3", async () => {
    const repo = await makeTempRepo();
    const docText = [
      "# Demo",
      "",
      "In today's fast-paced world, Demo leverages modern abstractions.",
      "",
      "## Features",
      "",
      "- Great tool that facilitates workflows.",
      "- Note that this example disables auth for simplicity.",
      "",
    ].join("\n");
    await writeFile(path.join(repo, "README.md"), docText, "utf8");
    await writeFile(path.join(repo, "TASTE.md"), "TASTE_SIGNAL: plain peer voice.", "utf8");
    await writeFile(path.join(repo, "REVIEW.md"), "REVIEW_SIGNAL: catch safe renames.", "utf8");
    await mkdir(path.join(repo, ".proser/surfaces"), { recursive: true });
    await writeFile(
      path.join(repo, ".proser/surfaces/readme.md"),
      "SURFACE_SIGNAL: lead with identity and minimal proof.",
      "utf8",
    );
    await writeFile(
      path.join(repo, ".proser/plans/readme.plan.md"),
      "## Locked invariants\n- PLAN_INVARIANT: First-time engineer decides fit in 60 seconds.\n",
      "utf8",
    );
    await mkdir(path.join(repo, ".proser/state/sessions"), { recursive: true });
    await writeFile(
      path.join(repo, ".proser/state/sessions/readme.jsonl"),
      JSON.stringify({ role: "user", content: "SECRET_CHAT_HISTORY_TOKEN" }) + "\n",
      "utf8",
    );

    const cfg = await loadConfig(repo);
    const docConfig = cfg.docs.readme;

    let capturedReq: LlmRequest | null = null;
    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        capturedReq = req;
        return {
          text: JSON.stringify({
            status: "critique",
            pillars: {
              altitude: 2,
              voice_anti_slop: 1,
              grounding: 2,
              concision: 2,
            },
            summary: "Essayistic preamble, generic Features boilerplate, and bolted-on caveat.",
            findings: [
              {
                pillar: "voice_anti_slop",
                category: "voice",
                section: "__lead__",
                quote: "In today's fast-paced world, Demo leverages modern abstractions.",
                detail: "Opens with generic AI throat-clearing and formal filler.",
                suggestion: "State what Demo does in one concrete sentence.",
              },
              {
                pillar: "concision",
                category: "structure",
                section: "Features",
                quote: "## Features",
                detail: "Generic Features bucket duplicates core capabilities.",
                suggestion: "Replace with a concrete workflow heading backed by a command.",
              },
              {
                pillar: "altitude",
                category: "caveat",
                section: "Features",
                quote: "Note that this example disables auth for simplicity.",
                detail: "Bolted-on negative-space disclaimer drags down README altitude.",
                suggestion: "Link to the authentication guide instead of hedging inline.",
              },
              {
                pillar: "grounding",
                category: "framing",
                section: "Features",
                quote: "Great tool that facilitates workflows.",
                detail: "Claim without proof artifact (4th finding should be capped).",
                suggestion: "Show a minimal runnable CLI command.",
              },
            ],
          }),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const result = await runEditorialCritic({
      repoRoot: repo,
      docConfig,
      config: cfg,
      llm: fakeLlm,
      telemetry: sampleTelemetry,
      slopTriage: sampleSlopTriage,
      shadowRubric: "SHADOW_RUBRIC_AXIS: prefer concrete mechanism over abstract slogan.",
    });

    expect(capturedReq).not.toBeNull();
    expect(capturedReq!.role).toBe("critic");
    expect((capturedReq!.tools ?? []).map((t) => t.name)).toEqual(["submit_review"]);
    expect(capturedReq!.messages).toHaveLength(1);
    expect(capturedReq!.systemPrompt).toContain("TASTE_SIGNAL");
    expect(capturedReq!.systemPrompt).toContain("REVIEW_SIGNAL");
    expect(capturedReq!.systemPrompt).toContain("SURFACE_SIGNAL");
    expect(capturedReq!.systemPrompt).toContain("SHADOW_RUBRIC_AXIS");
    expect(capturedReq!.messages[0].content).toContain("PLAN_INVARIANT");
    expect(capturedReq!.messages[0].content).toContain("formal-logic-verb");
    expect(capturedReq!.messages[0].content).toContain("essay_preamble");
    expect(capturedReq!.systemPrompt).not.toContain("SECRET_CHAT_HISTORY_TOKEN");
    expect(capturedReq!.messages[0].content).not.toContain("SECRET_CHAT_HISTORY_TOKEN");

    expect(result.status).toBe("critique");
    expect(result.pillars).toEqual({
      altitude: 2,
      voice_anti_slop: 1,
      grounding: 2,
      concision: 2,
    });
    expect(result.findings).toHaveLength(3);
    expect(result.findings[0].pillar).toBe("voice_anti_slop");
    expect(result.findings[0].quote).toBe(
      "In today's fast-paced world, Demo leverages modern abstractions.",
    );
  });

  it("accepts submit_review tool calls and nudges once when a single-shot reviewer answers in plain prose", async () => {
    const repo = await makeTempRepo();
    await writeFile(
      path.join(repo, "README.md"),
      "# Demo\n\nDemo syncs schemas to S3 in one command.\n",
      "utf8",
    );
    const cfg = await loadConfig(repo);
    const docConfig = cfg.docs.readme;
    const calls: LlmRequest[] = [];
    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        calls.push(req);
        if (calls.length === 1) {
          return {
            text: "Looks solid overall, no major issues.",
            toolCalls: [],
            stopReason: "stop",
          };
        }
        return {
          text: "",
          toolCalls: [
            {
              id: "tc-submit",
              name: "submit_review",
              arguments: {
                status: "pass",
                pillars: { altitude: 3, voice_anti_slop: 4, grounding: 3, concision: 4 },
                summary: "Clear and grounded.",
                findings: [],
              },
            },
          ],
          stopReason: "toolUse",
        };
      },
    };

    const result = await runEditorialCritic({
      repoRoot: repo,
      docConfig,
      config: cfg,
      llm: fakeLlm,
    });

    expect(calls).toHaveLength(2);
    expect(calls[1].messages.at(-1)?.content).toContain("submit_review");
    expect(result.status).toBe("pass");
    expect(result.pillars).toEqual({
      altitude: 3,
      voice_anti_slop: 4,
      grounding: 3,
      concision: 4,
    });
  });

  it("enforces quoted evidence for any pillar score <= 2 by rejecting unsubstantiated low scores", async () => {
    const repo = await makeTempRepo();
    await writeFile(
      path.join(repo, "README.md"),
      "# Demo\n\nDemo syncs local protobuf schemas to an S3 bucket in one command.\n",
      "utf8",
    );

    const fakeLlm: LlmClient = {
      async complete(): Promise<LlmResponse> {
        return {
          text: JSON.stringify({
            status: "critique",
            pillars: {
              altitude: 2,
              voice_anti_slop: 2,
              grounding: 3,
              concision: 4,
            },
            summary: "Vague friction without grounded quotes.",
            findings: [
              {
                pillar: "altitude",
                category: "altitude",
                detail: "Feels a little too terse.",
                suggestion: "Add more context.",
              },
              {
                pillar: "voice_anti_slop",
                category: "voice",
                quote: "This sentence does not exist anywhere in the document.",
                detail: "Hallucinated quote should not justify a <= 2 score.",
                suggestion: "Rewrite it.",
              },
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

    expect(result.pillars).toEqual({
      altitude: 3,
      voice_anti_slop: 3,
      grounding: 3,
      concision: 4,
    });
    expect(result.status).toBe("pass");
    expect(result.findings).toHaveLength(0);
  });

  it("runs position-swapped pairwise review (A, B) and (B, A), swaps per-draft telemetry, and selects the cleaner draft", async () => {
    const repo = await makeTempRepo();
    const cfg = await loadConfig(repo);
    const docConfig = cfg.docs.readme;

    const draftA = "# Demo\n\nIn today's landscape, Demo leverages modern workflows.\n";
    const draftB = "# Demo\n\nDemo runs isolated container builds in one command.\n";

    const telemetryA: ProseTelemetryReport = {
      ...sampleTelemetry,
      wordCount: 99,
      advisoryFlags: [
        {
          kind: "formal-logic-verb",
          line: 3,
          excerpt: "TELEMETRY_A_MARKER",
          message: "Formal filler.",
        },
      ],
    };
    const telemetryB: ProseTelemetryReport = {
      ...sampleTelemetry,
      wordCount: 11,
      advisoryFlags: [],
    };

    const requests: LlmRequest[] = [];
    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        requests.push(req);
        const prompt = req.messages[0].content;
        const draftASection = prompt.slice(
          prompt.indexOf("## Draft A"),
          prompt.indexOf("## Draft B"),
        );
        const cleanIsInSlotA = draftASection.includes("isolated container builds");

        const cleanScores = { altitude: 4, voice_anti_slop: 5, grounding: 5, concision: 4 };
        const sloppyScores = { altitude: 2, voice_anti_slop: 2, grounding: 2, concision: 3 };
        return {
          text: JSON.stringify({
            winner: cleanIsInSlotA ? "A" : "B",
            scoresA: cleanIsInSlotA ? cleanScores : sloppyScores,
            scoresB: cleanIsInSlotA ? sloppyScores : cleanScores,
            rationale: "The winning draft states the concrete capability immediately without AI preamble.",
            remainingDefects: [],
          }),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const result = await runPairwiseReviewer({
      repoRoot: repo,
      docConfig,
      config: cfg,
      llm: fakeLlm,
      draftA,
      draftB,
      telemetryA,
      telemetryB,
      shadowRubric: "SHADOW_PAIRWISE_AXIS: reject essayistic preambles.",
    });

    expect(requests).toHaveLength(2);
    // Pass 1 puts draftA + telemetryA in slot A; Pass 2 puts draftB in slot A and draftA + telemetryA in slot B.
    const pass1SlotA = requests[0].messages[0].content.slice(
      requests[0].messages[0].content.indexOf("## Draft A"),
      requests[0].messages[0].content.indexOf("## Draft B"),
    );
    const pass2SlotB = requests[1].messages[0].content.slice(
      requests[1].messages[0].content.indexOf("## Draft B"),
    );
    expect(pass1SlotA).toContain("TELEMETRY_A_MARKER");
    expect(pass2SlotB).toContain("TELEMETRY_A_MARKER");
    expect(requests[0].systemPrompt).toBe(requests[1].systemPrompt);
    expect(requests[0].systemPrompt).toContain("SHADOW_PAIRWISE_AXIS");

    expect(result.winner).toBe("B");
    expect(result.positionSwappedAgreement).toBe(true);
    expect(result.scoresA).toEqual({
      altitude: 2,
      voice_anti_slop: 2,
      grounding: 2,
      concision: 3,
    });
    expect(result.scoresB).toEqual({
      altitude: 4,
      voice_anti_slop: 5,
      grounding: 5,
      concision: 4,
    });
    expect(result.averageA).toBe(2.3);
    expect(result.averageB).toBe(4.5);
    expect(result.remainingDefects).toEqual([]);
  });

  it("flags positionSwappedAgreement: false and degrades to tie on order-flipping contradictions", async () => {
    const repo = await makeTempRepo();
    const cfg = await loadConfig(repo);
    const docConfig = cfg.docs.readme;

    // Position-biased judge always picks whichever draft is presented first ("A").
    const biasedLlm: LlmClient = {
      async complete(): Promise<LlmResponse> {
        return {
          text: JSON.stringify({
            winner: "A",
            scoresA: { altitude: 4, voice_anti_slop: 5, grounding: 3, concision: 4 },
            scoresB: { altitude: 3, voice_anti_slop: 3, grounding: 3, concision: 3 },
            rationale: "Draft A reads slightly better.",
            remainingDefects: [],
          }),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const result = await runPairwiseReviewer({
      repoRoot: repo,
      docConfig,
      config: cfg,
      llm: biasedLlm,
      draftA: "# Demo\n\nVersion one.\n",
      draftB: "# Demo\n\nVersion two.\n",
    });

    expect(result.positionSwappedAgreement).toBe(false);
    expect(result.winner).toBe("tie");
    expect(result.averageA).toBe(result.averageB);
  });

  it("preserves grounded reviewer lintWarnings on passing single-draft and pairwise reviews while rejecting ungrounded quotes", async () => {
    const repo = await makeTempRepo();
    const docText = "# Demo\n\nDemo compiles your rules into SQL that runs against those tables.\n";
    await writeFile(path.join(repo, "README.md"), docText, "utf8");
    const cfg = await loadConfig(repo);
    const docConfig = cfg.docs.readme;

    const singleResult = await runEditorialCritic({
      repoRoot: repo,
      docConfig,
      config: cfg,
      llm: {
        async complete(): Promise<LlmResponse> {
          return {
            text: "",
            stopReason: "toolUse",
            toolCalls: [
              {
                id: "tc-pass-lint",
                name: "submit_review",
                arguments: {
                  status: "pass",
                  pillars: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                  summary: "Clean overall, with one distal-demonstrative tic.",
                  findings: [],
                  lintWarnings: [
                    {
                      rule: "distal-backrefs",
                      section: "__lead__",
                      quote: "runs against those tables.",
                      detail: "Swaps 'your tables' to distal 'those tables'.",
                      suggestion: "Write 'runs against your tables.'",
                    },
                    {
                      rule: "hallucinated",
                      quote: "this quote does not exist anywhere in the draft",
                      detail: "Should be dropped because the quote is ungrounded.",
                      suggestion: "Ignore.",
                    },
                  ],
                },
              },
            ],
          };
        },
      },
    });

    expect(singleResult.status).toBe("pass");
    expect(singleResult.findings).toEqual([]);
    expect(singleResult.lintWarnings).toEqual([
      {
        rule: "distal-backrefs",
        section: "__lead__",
        quote: "runs against those tables.",
        detail: "Swaps 'your tables' to distal 'those tables'.",
        suggestion: "Write 'runs against your tables.'",
      },
    ]);

    const pairwiseResult = await runPairwiseReviewer({
      repoRoot: repo,
      docConfig,
      config: cfg,
      draftA: "# Demo\n\nIn today's landscape, Demo leverages workflows.\n",
      draftB: docText,
      llm: {
        async complete(req): Promise<LlmResponse> {
          const prompt = req.messages[0].content;
          const draftASection = prompt.slice(prompt.indexOf("## Draft A"), prompt.indexOf("## Draft B"));
          const bInSlotA = draftASection.includes("those tables");
          return {
            text: "",
            stopReason: "toolUse",
            toolCalls: [
              {
                id: "tc-pair-lint",
                name: "submit_pairwise_review",
                arguments: {
                  winner: bInSlotA ? "A" : "B",
                  scoresA: bInSlotA
                    ? { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 }
                    : { altitude: 2, voice_anti_slop: 2, grounding: 2, concision: 3 },
                  scoresB: bInSlotA
                    ? { altitude: 2, voice_anti_slop: 2, grounding: 2, concision: 3 }
                    : { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                  rationale: "Winning draft is direct and concrete.",
                  remainingDefects: [],
                  lintWarnings: [
                    {
                      rule: "distal-backrefs",
                      section: "__lead__",
                      quote: "runs against those tables.",
                      detail: "Swaps 'your tables' to distal 'those tables'.",
                      suggestion: "Write 'runs against your tables.'",
                    },
                  ],
                },
              },
            ],
          };
        },
      },
    });

    expect(pairwiseResult.winner).toBe("B");
    expect(pairwiseResult.remainingDefects).toEqual([]);
    expect(pairwiseResult.lintWarnings).toEqual([
      {
        rule: "distal-backrefs",
        section: "__lead__",
        quote: "runs against those tables.",
        detail: "Swaps 'your tables' to distal 'those tables'.",
        suggestion: "Write 'runs against your tables.'",
      },
    ]);
  });

  it("forwards editorial direction into single-draft critic and pairwise reviewer prompts", async () => {
    const repo = await makeTempRepo();
    const docText = "# Demo\n\nDemo validates configs locally.\n";
    await writeFile(path.join(repo, "README.md"), docText, "utf8");
    const cfg = await loadConfig(repo);
    const docConfig = cfg.docs.readme;
    const direction = "DIRECTION_TOKEN: keep scope to local validation; deliberately omit cloud sync.";

    const singleRequests: LlmRequest[] = [];
    await runEditorialCritic({
      repoRoot: repo,
      docConfig,
      config: cfg,
      draft: docText,
      plan: "## Locked invariants\n- PLAN_TOKEN: peer tone",
      direction,
      llm: {
        async complete(req): Promise<LlmResponse> {
          singleRequests.push(req);
          return {
            text: "",
            stopReason: "toolUse",
            toolCalls: [{
              id: "tc-dir-single",
              name: "submit_review",
              arguments: {
                status: "pass",
                pillars: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                summary: "Clean.",
                findings: [],
              },
            }],
          };
        },
      },
    });
    expect(singleRequests).toHaveLength(1);
    expect(singleRequests[0].systemPrompt).toContain("Editorial direction");
    const singleMsg = singleRequests[0].messages[0].content;
    expect(singleMsg).toContain("## Editorial direction for this pass");
    expect(singleMsg).toContain("DIRECTION_TOKEN");
    expect(singleMsg.indexOf("## Editorial brief")).toBeLessThan(singleMsg.indexOf("## Editorial direction for this pass"));

    const pairRequests: LlmRequest[] = [];
    await runPairwiseReviewer({
      repoRoot: repo,
      docConfig,
      config: cfg,
      draftA: docText,
      draftB: "# Demo\n\nDemo checks config files offline.\n",
      plan: null,
      direction,
      llm: {
        async complete(req): Promise<LlmResponse> {
          pairRequests.push(req);
          return {
            text: "",
            stopReason: "toolUse",
            toolCalls: [{
              id: "tc-dir-pair",
              name: "submit_pairwise_review",
              arguments: {
                winner: "A",
                scoresA: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                scoresB: { altitude: 3, voice_anti_slop: 3, grounding: 3, concision: 3 },
                rationale: "Matches direction.",
                remainingDefects: [],
              },
            }],
          };
        },
      },
    });
    expect(pairRequests).toHaveLength(2);
    for (const req of pairRequests) {
      expect(req.systemPrompt).toContain("Editorial direction");
      expect(req.messages[0].content).toContain("## Editorial direction for this pass");
      expect(req.messages[0].content).toContain("DIRECTION_TOKEN");
    }
  });
});
