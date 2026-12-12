import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reviseDocument } from "../src/engine/revise.js";
import type { LlmClient, LlmRequest, LlmResponse } from "../src/types.js";
import { initWorkspace, MissingModelConfigError } from "../src/workspace/config.js";
import { DocLockError, withDocLock } from "../src/workspace/fs.js";

const tempDirs: string[] = [];

async function makeTempRepo(options?: { withDefaults?: boolean }): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "proser-engine-"));
  tempDirs.push(dir);
  await initWorkspace(dir, {
    targetDoc: "README.md",
    surface: "readme",
    ...(options?.withDefaults === false
      ? {}
      : { provider: "openai-codex", model: "gpt-6.1-sol" }),
  });
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const SAMPLE_PLAN = `---
doc: README.md
surface: readme
target_length: concise
---

# Demo Tool (Plan)

## Reader and job
- **Target reader:** Engineer evaluating Demo Tool.
- **Assumed baseline (internal scoping only):** Comfortable with CLI tools.
- **Page job:** Explain what Demo Tool does in under a minute.

## Opening beat
- **Lead capability or problem:** Fast local validation without cloud setup.
- **Primary payoff:** Runs in milliseconds from one command.

## Narrative arc and Core Takeaways

### Local validation
- **Reader question:** How does it fit my workflow?
- **Core takeaways:**
  - Single CLI command checks the workspace.
  - Zero network calls keep runs deterministic.
- **Proof artifact:** \`demo check\`
- **Boundary / handoff:** Link to docs/reference.md

## Explicit Deferrals (do not include on this page)
- CI integration -> docs/ci.md

## Preserved anchors
- Keep the Apache-2.0 license line verbatim.

## Voice and register notes
- Peer engineer: calm, direct, concrete.

## Verified facts and snippets
- CLI command is \`demo check\` (package.json).
`;

describe("reviseDocument engine invariants", () => {
  it("enforces strict Writer amnesia: zero tools, single message, no raw user feedback", async () => {
    const repo = await makeTempRepo();
    const rawFeedback = "UNIQUE_RAW_FEEDBACK_TOKEN_99123 make it punchier";
    const capturedRequests: LlmRequest[] = [];

    let plannerTurn = 0;
    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        capturedRequests.push(req);

        if (req.role === "planner") {
          plannerTurn += 1;
          if (plannerTurn === 1) {
            return {
              text: "",
              toolCalls: [
                {
                  id: "tc-1",
                  name: "write_plan",
                  arguments: { content: SAMPLE_PLAN },
                },
              ],
              stopReason: "toolUse",
            };
          }
          return {
            text: JSON.stringify({
              mode: "full",
              summary: "Created initial README plan.",
            }),
            toolCalls: [],
            stopReason: "stop",
          };
        }

        if (req.role === "writer") {
          return {
            text: "# Demo Tool\n\nFast local validation without cloud setup.\n\n## Local validation\n\nRun `demo check` to validate your workspace deterministically.\n",
            toolCalls: [],
            stopReason: "stop",
          };
        }

        if (req.role === "verifier") {
          return {
            text: JSON.stringify([
              {
                claim: "demo check",
                status: "verified",
                detail: "Matches package.json",
              },
            ]),
            toolCalls: [],
            stopReason: "stop",
          };
        }

        if (req.role === "coldReader") {
          return {
            text: JSON.stringify([
              {
                status: "ok",
                detail: "Clear opening and concrete command.",
              },
            ]),
            toolCalls: [],
            stopReason: "stop",
          };
        }

        throw new Error(`Unexpected role: ${req.role}`);
      },
    };

    const result = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: rawFeedback,
      llm: fakeLlm,
    });

    const writerReq = capturedRequests.find((r) => r.role === "writer");
    expect(writerReq).toBeDefined();
    expect(writerReq!.tools ?? []).toHaveLength(0);
    expect(writerReq!.messages).toHaveLength(1);
    expect(writerReq!.messages[0].role).toBe("user");
    expect(writerReq!.messages[0].content).not.toContain(rawFeedback);
    expect(writerReq!.messages[0].content).toContain("# Demo Tool (Plan)");
    expect(writerReq!.reasoning).toBe("low");

    const coldReaderReq = capturedRequests.find((r) => r.role === "coldReader");
    expect(coldReaderReq).toBeDefined();
    expect(coldReaderReq!.tools ?? []).toHaveLength(0);
    expect(coldReaderReq!.messages[0].content).not.toContain("# Demo Tool (Plan)");

    expect(result.autoRepairRan).toBe(false);
    expect(result.manualEditDetected).toBe(false);
    expect(result.initMode).toBe("fresh");
    const written = await readFile(path.join(repo, "README.md"), "utf8");
    expect(written).toContain("demo check");
  });

  it("auto-selects adopt mode when <doc>.md exists without a plan and requires explicit model/provider when unconfigured", async () => {
    const repo = await makeTempRepo({ withDefaults: false });
    await writeFile(
      path.join(repo, "README.md"),
      "# Existing Tool\n\nExisting carefully authored prose.\n",
      "utf8",
    );

    const noopLlm: LlmClient = {
      async complete(): Promise<LlmResponse> {
        return { text: "{}", toolCalls: [], stopReason: "stop" };
      },
    };

    await expect(
      reviseDocument({
        repoRoot: repo,
        doc: "README.md",
        rawUserFeedback: "Tighten the intro",
        skipVerify: true,
        llm: noopLlm,
      }),
    ).rejects.toThrow(MissingModelConfigError);

    let plannerPrompt = "";
    let wrote = false;
    const adoptLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        if (req.role === "planner") {
          plannerPrompt = req.messages[0].content;
          if (!wrote) {
            wrote = true;
            return {
              text: "",
              toolCalls: [
                { id: "tc-a", name: "write_plan", arguments: { content: SAMPLE_PLAN } },
              ],
              stopReason: "toolUse",
            };
          }
          return {
            text: JSON.stringify({ mode: "full", summary: "Adopted existing README." }),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        return { text: "# Existing Tool\n\nTighter prose.\n", toolCalls: [], stopReason: "stop" };
      },
    };

    const result = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Tighten the intro",
      provider: "openai-codex",
      model: "gpt-6.1-sol",
      skipVerify: true,
      llm: adoptLlm,
    });

    expect(result.initMode).toBe("adopt");
    expect(plannerPrompt).toContain("ADOPT EXISTING DOCUMENT");
  });

  it("caps factual auto-repair at 1 cycle even when verifier stays stale", async () => {
    const repo = await makeTempRepo();
    let writerCalls = 0;
    let verifierCalls = 0;
    let plannerNeedsWrite = true;

    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        if (req.role === "planner") {
          if (plannerNeedsWrite) {
            plannerNeedsWrite = false;
            return {
              text: "",
              toolCalls: [
                {
                  id: `tc-${Math.random()}`,
                  name: "write_plan",
                  arguments: { content: SAMPLE_PLAN },
                },
              ],
              stopReason: "toolUse",
            };
          }
          plannerNeedsWrite = true;
          return {
            text: JSON.stringify({ mode: "full", summary: "Updated plan." }),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        if (req.role === "writer") {
          writerCalls += 1;
          return {
            text: `# Demo Tool\n\nDraft ${writerCalls}.\n`,
            toolCalls: [],
            stopReason: "stop",
          };
        }
        if (req.role === "verifier") {
          verifierCalls += 1;
          return {
            text: JSON.stringify([
              {
                claim: "demo --bad-flag",
                status: "stale",
                detail: "Flag does not exist.",
              },
            ]),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        return {
          text: JSON.stringify([{ status: "ok", detail: "Readable." }]),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const result = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Write README",
      llm: fakeLlm,
    });

    expect(result.autoRepairRan).toBe(true);
    expect(writerCalls).toBe(2);
    expect(verifierCalls).toBe(2);
    expect(result.verdicts?.factual[0].status).toBe("stale");
  });

  it("detects manual edits to <doc>.md and rejects concurrent locks", async () => {
    const repo = await makeTempRepo();
    let sawDriftNotice = false;

    const makeFakeLlm = (): LlmClient => {
      let wrote = false;
      return {
        async complete(req: LlmRequest): Promise<LlmResponse> {
          if (req.role === "planner") {
            if (
              req.messages.some(
                (m) => m.role === "user" && m.content.includes("Manual edit detected"),
              )
            ) {
              sawDriftNotice = true;
            }
            if (!wrote) {
              wrote = true;
              return {
                text: "",
                toolCalls: [
                  { id: "tc-w", name: "write_plan", arguments: { content: SAMPLE_PLAN } },
                ],
                stopReason: "toolUse",
              };
            }
            return {
              text: JSON.stringify({ mode: "full", summary: "Done." }),
              toolCalls: [],
              stopReason: "stop",
            };
          }
          if (req.role === "writer") {
            return { text: "# Demo Tool\n\nCompiled prose.\n", toolCalls: [], stopReason: "stop" };
          }
          return { text: "[]", toolCalls: [], stopReason: "stop" };
        },
      };
    };

    await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Initial draft",
      skipVerify: true,
      llm: makeFakeLlm(),
    });

    await writeFile(path.join(repo, "README.md"), "# Demo Tool\n\nHuman edited line.\n", "utf8");

    const second = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Polish intro",
      skipVerify: true,
      llm: makeFakeLlm(),
    });

    expect(second.manualEditDetected).toBe(true);
    expect(sawDriftNotice).toBe(true);

    await withDocLock(repo, "readme", async () => {
      await expect(
        reviseDocument({
          repoRoot: repo,
          doc: "README.md",
          rawUserFeedback: "Concurrent call",
          skipVerify: true,
          llm: makeFakeLlm(),
        }),
      ).rejects.toThrow(DocLockError);
    });
  });

  it("loads custom PLANS.md and surface style guides and resolves Writer needs_info gaps via Planner", async () => {
    const repo = await makeTempRepo();
    await writeFile(
      path.join(repo, "PLANS.md"),
      "# Custom Plan Skill\nUse custom sections tailored to this repo.\n",
      "utf8",
    );
    await writeFile(
      path.join(repo, "README-STYLE.md"),
      "# Custom Readme Style\nWrite in crisp architectural prose.\n",
      "utf8",
    );

    const cfgPath = path.join(repo, ".proser", "config.json");
    const cfg = JSON.parse(await readFile(cfgPath, "utf8"));
    cfg.guides = {
      plan: "PLANS.md",
      surfaces: { readme: "README-STYLE.md" },
    };
    await writeFile(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

    const captured: LlmRequest[] = [];
    let plannerCalls = 0;
    let writerCalls = 0;

    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        captured.push(req);
        if (req.role === "planner") {
          plannerCalls += 1;
          if (plannerCalls === 1 || plannerCalls === 3) {
            return {
              text: "",
              toolCalls: [
                {
                  id: `tc-p-${plannerCalls}`,
                  name: "write_plan",
                  arguments: {
                    content:
                      "---\ndoc: README.md\nsurface: readme\n---\n\n# Custom Plan\n\n## Overview\n- Fact: Puddle links to https://puddledb.dev\n",
                  },
                },
              ],
              stopReason: "toolUse",
            };
          }
          return {
            text: JSON.stringify({ mode: "full", summary: "Plan ready." }),
            toolCalls: [],
            stopReason: "stop",
          };
        }

        if (req.role === "writer") {
          writerCalls += 1;
          if (writerCalls === 1) {
            return {
              text: [
                "```proser-needs-info",
                JSON.stringify({
                  gaps: [
                    {
                      section: "Storage",
                      question: "What is Puddle and what URL should it link to?",
                      blocking: true,
                    },
                  ],
                }),
                "```",
              ].join("\n"),
              toolCalls: [],
              stopReason: "stop",
            };
          }
          return {
            text: "# Demo Tool\n\nUses [Puddle](https://puddledb.dev) for SQLite on S3.\n<!-- proser:gaps [{\"section\":\"Overview\",\"question\":\"A CLI snippet could help\",\"blocking\":false}] -->",
            toolCalls: [],
            stopReason: "stop",
          };
        }

        return { text: "[]", toolCalls: [], stopReason: "stop" };
      },
    };

    const result = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Draft README",
      skipVerify: true,
      llm: fakeLlm,
    });

    const firstPlanner = captured.find((r) => r.role === "planner");
    const firstWriter = captured.find((r) => r.role === "writer");
    expect(firstPlanner?.systemPrompt).toContain("Custom Plan Skill");
    expect(firstWriter?.systemPrompt).toContain("Custom Readme Style");

    expect(writerCalls).toBe(2);
    expect(result.writerGapResolutionRan).toBe(true);
    expect(result.writerGaps).toHaveLength(1);
    expect(result.writerGaps[0].blocking).toBe(false);

    const written = await readFile(path.join(repo, "README.md"), "utf8");
    expect(written).toContain("https://puddledb.dev");
    expect(written).not.toContain("proser:gaps");
  });
});
