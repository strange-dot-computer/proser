import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reviseDocument } from "../src/engine/revise.js";
import type { LlmClient, LlmRequest, LlmResponse } from "../src/types.js";
import {
  initWorkspace,
  loadConfig,
  saveConfig,
  MissingModelConfigError,
  resolvePlanLintOptions,
  resolveStaticScanOptions,
} from "../src/workspace/config.js";
import { DocLockError, withDocLock } from "../src/workspace/fs.js";
import { loadFactCards, loadState } from "../src/workspace/state.js";

const tempDirs: string[] = [];

async function makeTempRepo(options?: { withDefaults?: boolean }): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "proser-v2-engine-"));
  tempDirs.push(dir);
  await initWorkspace(dir, {
    targetDoc: "README.md",
    surface: "readme",
    ...(options?.withDefaults === false
      ? {}
      : { provider: "vercel-ai-gateway", model: "google/gemini-4-neon" }),
  });
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Proser v0.2 writing harness engine", () => {
  it("supports Editorial steering (steerPrompt, background, peerDocs, anchored existingDoc) and Writer continue vs. fresh rotation", async () => {
    const repo = await makeTempRepo();
    await mkdir(path.join(repo, "docs"), { recursive: true });
    const peers = Array.from({ length: 6 }, (_, i) => `docs/peer-${i}.md`);
    for (const [i, peer] of peers.entries()) {
      await writeFile(
        path.join(repo, peer),
        `---\nroute: /guide/${i}\ndescription: Run locally with Docker.\n---\n# Peer ${i}\n\n## Setup ${i}\n\n` +
          "Full peer body. ".repeat(550),
      );
    }
    await writeFile(
      path.join(repo, "README.md"),
      "# Demo Tool\n\nOriginal intro.\n\n## Usage\n\nRun `demo`.\n",
      "utf8",
    );

    const writerRequests: LlmRequest[] = [];
    const plannerRequests: LlmRequest[] = [];
    let round = 0;

    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        if (req.role === "planner") {
          plannerRequests.push(req);
          round += 1;
          if (round === 1) {
            return {
              text: JSON.stringify({
                mode: "fresh_doc",
                anchored: true,
                steerPrompt: "Lead with capability payoff while keeping existing structure.",
                background: "CLI supports `demo check --fast`.",
                peerDocs: peers,
                summary: "Anchored fresh pass with peer doc.",
              }),
              toolCalls: [],
              stopReason: "stop",
            };
          }
          if (round === 2) {
            return {
              text: JSON.stringify({
                mode: "continue",
                steerPrompt: "Tighten the opening sentence.",
                summary: "Follow-up polish on active Writer session.",
              }),
              toolCalls: [],
              stopReason: "stop",
            };
          }
          return {
            text: JSON.stringify({
              mode: "continue",
              steerPrompt: "Rewrite intro cleanly.",
              summary: "Will be overridden to fresh by caller.",
            }),
            toolCalls: [],
            stopReason: "stop",
          };
        }

        if (req.role === "writer") {
          writerRequests.push(req);
          const n = writerRequests.length;
          return {
            text: `# Demo Tool\n\nDraft ${n} with \`demo check --fast\`.\n\n## Usage\n\nSee [Getting started](./docs/getting-started.md).\n`,
            toolCalls: [],
            stopReason: "stop",
          };
        }

        return { text: "[]", toolCalls: [], stopReason: "stop" };
      },
    };

    // Round 1: anchored fresh_doc without requiring a persisted .plan.md
    const r1 = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Improve the intro for a cold reader",
      llm: fakeLlm,
    });

    expect(r1.writerLifecycle).toBe("fresh_doc");
    expect(r1.writerTurnCount).toBe(1);
    expect(writerRequests[0].messages).toHaveLength(1);
    expect(writerRequests[0].messages[0].content).toContain("Original intro.");
    expect(writerRequests[0].messages[0].content).toContain("Lead with capability payoff");
    expect(writerRequests[0].messages[0].content).toContain("demo check --fast");
    expect(writerRequests[0].messages[0].content).toContain("Run locally with Docker.");

    const prompt = writerRequests[0].messages[0].content;
    expect(prompt.length).toBeLessThan(2_500);
    for (const [i, peer] of peers.entries()) {
      expect(prompt).toContain(peer);
      expect(prompt).toContain(`Setup ${i}`);
      expect(prompt).toContain(`/guide/${i}`);
    }
    expect(prompt).not.toContain("Full peer body.");

    // Round 2: continue reuses Writer session (3 messages: user, assistant, follow-up user)
    const r2 = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Tighten the opening sentence",
      llm: fakeLlm,
    });

    expect(r2.writerLifecycle).toBe("continue");
    expect(r2.writerTurnCount).toBe(2);
    expect(writerRequests[1].messages).toHaveLength(3);
    expect(writerRequests[1].messages[2].content).toContain("Tighten the opening sentence.");
    expect(plannerRequests[1].messages.at(-1)?.content).toContain("writerTurnCount: 1");

    // Round 3: a fresh session can opt in to complete peer text.
    const config = await loadConfig(repo);
    config.writer = { includeFullPeerDocs: true };
    config.docs.readme.peerDocs = [peers[0]];
    await saveConfig(repo, config);
    const r3 = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Fresh pass on the intro",
      lifecycleOverride: "fresh",
      llm: fakeLlm,
    });

    expect(r3.writerLifecycle).toBe("fresh_doc");
    expect(r3.writerTurnCount).toBe(1);
    expect(writerRequests[2].messages).toHaveLength(1);
    expect(writerRequests[2].messages[0].content).toContain("Full peer body.");

    const state = await loadState(repo);
    expect(state.docs.readme.writerTurnCount).toBe(1);
  });

  it("feeds built-in local exploration to the planner as Markdown and persists read provenance", async () => {
    const repo = await makeTempRepo();
    const config = await loadConfig(repo);
    config.subagents = { exploration: { type: "pi-ai" } };
    await saveConfig(repo, config);
    const current = "# Original\n";
    await writeFile(path.join(repo, "README.md"), current);
    await writeFile(path.join(repo, "server.ts"), "const port = 8080;\n");
    const question = "What is the default port?";
    const answer = "**Default port:** 8080.";
    let plannerSawAnswer = false;
    const result = await reviseDocument({
      repoRoot: repo, doc: "README.md", rawUserFeedback: question, researchMode: "local",
      llm: { async complete(req): Promise<LlmResponse> {
        const priorResult = req.messages.find((message) => message.role === "toolResult");
        if (req.role === "researcher") {
          if (!priorResult) return { text: "", stopReason: "toolUse", toolCalls: [
            { id: "source", name: "read_file", arguments: { path: "server.ts" } },
          ] };
          expect(priorResult.content).toContain("const port = 8080");
          return { text: answer, toolCalls: [], stopReason: "stop" };
        }
        expect(req.role).toBe("planner");
        if (!priorResult) return { text: "", stopReason: "toolUse", toolCalls: [
          { id: "research", name: "research_code", arguments: { question } },
        ] };
        expect(priorResult.content).toBe(answer);
        plannerSawAnswer = true;
        return { text: '{"mode":"none","summary":"Verified."}', toolCalls: [], stopReason: "stop" };
      } },
    });
    expect(plannerSawAnswer).toBe(true);
    expect(result.directive.mode).toBe("none");
    expect(await loadFactCards(repo, "readme")).toMatchObject([{ question, answer, provenance: ["server.ts"] }]);
    expect(await readFile(path.join(repo, "README.md"), "utf8")).toBe(current);
  });

  it("supports host-yield researchMode: withholds local research_code tool and returns researchQuestions without modifying <doc>.md", async () => {
    const repo = await makeTempRepo();
    await writeFile(path.join(repo, "README.md"), "# Original\n\nUntouched.\n", "utf8");

    let plannerToolNames: string[] = [];
    let writerCalled = false;

    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        if (req.role === "planner") {
          plannerToolNames = (req.tools ?? []).map((t) => t.name);
          return {
            text: JSON.stringify({
              mode: "needs_research",
              researchQuestions: [
                "Does AUTH_MODE=none start the container without TOKENS?",
              ],
              summary: "Need host coding agent to verify AUTH_MODE=none.",
            }),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        if (req.role === "writer") {
          writerCalled = true;
        }
        return { text: "", toolCalls: [], stopReason: "stop" };
      },
    };

    const res = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Can we show a no-auth docker run example?",
      researchMode: "host",
      llm: fakeLlm,
    });

    expect(plannerToolNames).not.toContain("research_code");
    expect(writerCalled).toBe(false);
    expect(res.directive.mode).toBe("needs_research");
    expect(res.researchQuestions).toEqual([
      "Does AUTH_MODE=none start the container without TOKENS?",
    ]);
    expect(await readFile(path.join(repo, "README.md"), "utf8")).toBe(
      "# Original\n\nUntouched.\n",
    );
  });

  it("sends a lead-only output contract through the fresh section Writer path", async () => {
    const repo = await makeTempRepo();
    const frontmatter = "---\ntitle: Demo\n---\n";
    const section = "## Usage\n\nRun the demo.\n";
    await writeFile(path.join(repo, "README.md"), frontmatter + "\nOld lead.\n\n" + section);
    const fakeLlm: LlmClient = {
      async complete(req) {
        if (req.role === "writer") {
          expect(req.systemPrompt).toContain("Output ONLY the opening paragraphs");
          expect(req.messages[0].content).toContain("Opening paragraphs");
          expect(req.messages[0].content).toContain(section.trim());
          expect(req.messages[0].content).not.toContain("Old lead.");
          return { text: "New lead.", toolCalls: [], stopReason: "stop" };
        }
        return {
          text: JSON.stringify({ mode: "fresh_section", targetSection: "Opening" }),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };
    const result = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Replace the opening",
      llm: fakeLlm,
    });
    expect(result.writerLifecycle).toBe("fresh_section");
    expect(await readFile(path.join(repo, "README.md"), "utf8")).toBe(
      frontmatter + "\nNew lead.\n\n" + section,
    );
  });

  it("supports clean-slate fresh_doc (anchored: false) and fresh_section splicing with leading ## headings", async () => {
    const repo = await makeTempRepo();
    await writeFile(
      path.join(repo, "README.md"),
      "# Demo\n\n## Intro\n\nKeep me.\n\n## Storage\n\nOld storage text.\n\n## License\n\nApache-2.0.\n",
      "utf8",
    );

    const writerRequests: LlmRequest[] = [];
    let step = 0;

    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        if (req.role === "planner") {
          step += 1;
          if (step === 1) {
            return {
              text: JSON.stringify({
                mode: "fresh_section",
                targetSection: "## Storage",
                steerPrompt: "Rewrite Storage concisely.",
                summary: "Reset Storage section.",
              }),
              toolCalls: [],
              stopReason: "stop",
            };
          }
          return {
            text: JSON.stringify({
              mode: "fresh_doc",
              anchored: false,
              steerPrompt: "Write a clean-slate README from scratch.",
              background: "Demo is a zero-config CLI.",
              summary: "Clean-slate rewrite.",
            }),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        if (req.role === "writer") {
          writerRequests.push(req);
          if (writerRequests.length === 1) {
            return {
              text: "## Storage\n\nNew storage text.\n",
              toolCalls: [],
              stopReason: "stop",
            };
          }
          return {
            text: "# Demo\n\nBrand new clean-slate README.\n",
            toolCalls: [],
            stopReason: "stop",
          };
        }
        return { text: "[]", toolCalls: [], stopReason: "stop" };
      },
    };

    const secRes = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Rewrite Storage",
      llm: fakeLlm,
    });

    expect(secRes.writerLifecycle).toBe("fresh_section");
    const afterSection = await readFile(path.join(repo, "README.md"), "utf8");
    expect((afterSection.match(/^## Storage$/gm) ?? [])).toHaveLength(1);
    expect(afterSection).toContain("New storage text.");
    expect(afterSection).toContain("Keep me.");
    expect(afterSection).toContain("Apache-2.0.");

    await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Start over clean",
      llm: fakeLlm,
    });

    expect(writerRequests[1].messages[0].content).not.toContain("New storage text.");
    expect(writerRequests[1].messages[0].content).toContain("Demo is a zero-config CLI.");
  });

  it("keeps post-write review non-blocking by default and caps opt-in autoRepair at 1 cycle", async () => {
    const repo = await makeTempRepo();
    let writerCalls = 0;
    let verifierCalls = 0;

    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        if (req.role === "planner") {
          return {
            text: JSON.stringify({
              mode: "fresh_doc",
              steerPrompt: "Draft README.",
              summary: "Draft.",
            }),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        if (req.role === "writer") {
          writerCalls += 1;
          return {
            text: `# Demo\n\nDraft ${writerCalls}.\n`,
            toolCalls: [],
            stopReason: "stop",
          };
        }
        if (req.role === "verifier") {
          verifierCalls += 1;
          return {
            text: JSON.stringify([
              { claim: "demo --bad", status: "stale", detail: "Unknown flag." },
            ]),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        return {
          text: JSON.stringify([{ status: "ok", detail: "Clear." }]),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const nonBlocking = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Draft README",
      runVerify: true,
      llm: fakeLlm,
    });

    expect(nonBlocking.autoRepairRan).toBe(false);
    expect(writerCalls).toBe(1);
    expect(verifierCalls).toBe(1);
    expect(nonBlocking.verdicts?.factual[0].status).toBe("stale");

    writerCalls = 0;
    verifierCalls = 0;
    const withRepair = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Draft README",
      runVerify: true,
      autoRepair: true,
      llm: fakeLlm,
    });

    expect(withRepair.autoRepairRan).toBe(true);
    expect(writerCalls).toBe(2);
    expect(verifierCalls).toBe(2);
  });

  it("forces fresh anchored Writer rotation after manual edits, handles Writer needs_info, checks missing config, and enforces doc locks", async () => {
    const repoNoDefaults = await makeTempRepo({ withDefaults: false });
    await expect(
      reviseDocument({
        repoRoot: repoNoDefaults,
        doc: "README.md",
        rawUserFeedback: "Draft",
        llm: { async complete() { return { text: "{}", toolCalls: [], stopReason: "stop" }; } },
      }),
    ).rejects.toThrow(MissingModelConfigError);

    const repo = await makeTempRepo();
    const writerRequests: LlmRequest[] = [];
    let plannerCount = 0;
    let writerCount = 0;

    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        if (req.role === "planner") {
          plannerCount += 1;
          if (plannerCount === 1) {
            return {
              text: JSON.stringify({
                mode: "fresh_doc",
                steerPrompt: "Initial draft.",
                summary: "Init.",
              }),
              toolCalls: [],
              stopReason: "stop",
            };
          }
          if (plannerCount === 2) {
            // Even if Editorial asks to continue after a manual edit, harness upgrades to fresh_doc anchored
            return {
              text: JSON.stringify({
                mode: "continue",
                steerPrompt: "Polish human edited section.",
                summary: "Polish.",
              }),
              toolCalls: [],
              stopReason: "stop",
            };
          }
          return {
            text: JSON.stringify({
              mode: "fresh_doc",
              anchored: true,
              steerPrompt: "Include Puddle link.",
              background: "Puddle URL is https://puddledb.dev",
              summary: "Resolved gap.",
            }),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        if (req.role === "writer") {
          writerCount += 1;
          writerRequests.push(req);
          if (writerCount === 2) {
            return {
              text: '```proser-needs-info\n{"gaps":[{"section":"Storage","question":"What is Puddle URL?","blocking":true}]}\n```',
              toolCalls: [],
              stopReason: "stop",
            };
          }
          return {
            text: `# Demo\n\nWrite ${writerCount} with [Puddle](https://puddledb.dev).\n`,
            toolCalls: [],
            stopReason: "stop",
          };
        }
        return { text: "[]", toolCalls: [], stopReason: "stop" };
      },
    };

    await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Initial draft",
      llm: fakeLlm,
    });

    await writeFile(
      path.join(repo, "README.md"),
      "# Demo\n\nHuman carefully crafted line.\n",
      "utf8",
    );

    const second = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Polish my edit",
      llm: fakeLlm,
    });

    expect(second.manualEditDetected).toBe(true);
    expect(second.writerLifecycle).toBe("fresh_doc");
    expect(second.writerGapResolutionRan).toBe(true);
    expect(writerRequests[1].messages).toHaveLength(1);
    expect(writerRequests[1].messages[0].content).toContain("Human carefully crafted line.");
    expect(await readFile(path.join(repo, "README.md"), "utf8")).toContain("https://puddledb.dev");

    await withDocLock(repo, "readme", async () => {
      await expect(
        reviseDocument({
          repoRoot: repo,
          doc: "README.md",
          rawUserFeedback: "Concurrent call",
          llm: fakeLlm,
        }),
      ).rejects.toThrow(DocLockError);
    });
  });

  it("routes TASTE.md to Editorial and Writer while scoping EDITORIAL.md/PLANS.md, WRITER.md/surfaces, and REVIEW.md to their owning agents", async () => {
    const repo = await makeTempRepo();
    await mkdir(path.join(repo, ".proser", "surfaces"), { recursive: true });
    await writeFile(path.join(repo, "TASTE.md"), "SHARED_TASTE_TOKEN: direct engineering voice.", "utf8");
    await writeFile(path.join(repo, "EDITORIAL.md"), "EDITORIAL_RULE_TOKEN: reject laundry lists.", "utf8");
    await writeFile(path.join(repo, "PLANS.md"), "EDITORIAL_PLAN_TOKEN: terse bullets only.", "utf8");
    await writeFile(path.join(repo, "WRITER.md"), "WRITER_STYLE_TOKEN: vary sentence cadence.", "utf8");
    await writeFile(path.join(repo, "REVIEW.md"), "COLD_REVIEW_TOKEN: catch dead weight.", "utf8");
    await writeFile(
      path.join(repo, ".proser", "surfaces", "readme.md"),
      "WRITER_SURFACE_TOKEN: lead with capability.",
      "utf8",
    );

    const captured: LlmRequest[] = [];
    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        captured.push(req);
        if (req.role === "planner") {
          return {
            text: JSON.stringify({
              mode: "fresh_doc",
              steerPrompt: "Draft README.",
              summary: "Draft.",
            }),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        if (req.role === "writer") {
          return {
            text: "# Demo\n\nCrisp prose.\n",
            toolCalls: [],
            stopReason: "stop",
          };
        }
        return {
          text: JSON.stringify([{ status: "ok", detail: "Tight prose." }]),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Draft README",
      runColdRead: true,
      llm: fakeLlm,
    });

    const plannerReq = captured.find((r) => r.role === "planner")!;
    const writerReq = captured.find((r) => r.role === "writer")!;
    const coldReq = captured.find((r) => r.role === "coldReader")!;

    expect(plannerReq.systemPrompt).toContain("SHARED_TASTE_TOKEN");
    expect(plannerReq.systemPrompt).toContain("EDITORIAL_RULE_TOKEN");
    expect(plannerReq.systemPrompt).toContain("EDITORIAL_PLAN_TOKEN");
    expect(plannerReq.systemPrompt).not.toContain("WRITER_STYLE_TOKEN");
    expect(plannerReq.systemPrompt).not.toContain("WRITER_SURFACE_TOKEN");
    expect(plannerReq.systemPrompt).not.toContain("COLD_REVIEW_TOKEN");

    expect(writerReq.systemPrompt).toContain("SHARED_TASTE_TOKEN");
    expect(writerReq.systemPrompt).toContain("WRITER_STYLE_TOKEN");
    expect(writerReq.systemPrompt).toContain("WRITER_SURFACE_TOKEN");
    expect(writerReq.systemPrompt).not.toContain("EDITORIAL_RULE_TOKEN");
    expect(writerReq.systemPrompt).not.toContain("EDITORIAL_PLAN_TOKEN");
    expect(writerReq.systemPrompt).not.toContain("COLD_REVIEW_TOKEN");

    expect(coldReq.systemPrompt).toContain("COLD_REVIEW_TOKEN");
    expect(coldReq.systemPrompt).not.toContain("EDITORIAL_PLAN_TOKEN");
  });

  it("surfaces Editorial suggestedGuidance without mutating files and scopes lint.forbidEmDash to output prose", async () => {
    const repo = await makeTempRepo();
    const cfgPath = path.join(repo, ".proser", "config.json");
    const cfg = JSON.parse(await readFile(cfgPath, "utf8"));
    cfg.lint = { forbidEmDash: true };
    await writeFile(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

    expect(resolvePlanLintOptions(cfg).forbidEmDash).toBe(false);
    expect(resolveStaticScanOptions(cfg).forbidEmDash).toBe(true);

    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        if (req.role === "planner") {
          return {
            text: JSON.stringify({
              mode: "fresh_doc",
              steerPrompt: "Reframe overview around capabilities.",
              suggestedGuidance: [
                {
                  target: "surface:readme",
                  principle: "Describe capabilities rather than env vars in cold-read READMEs.",
                  rationale: "Avoids overwhelming first-time readers with config flags.",
                },
              ],
              summary: "Reframed README.",
            }),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        return {
          text: "# Demo\n\nClear capability overview.\n",
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const res = await reviseDocument({
      repoRoot: repo,
      doc: "README.md",
      rawUserFeedback: "Talk about features, not env var flags",
      llm: fakeLlm,
    });

    expect(res.suggestedGuidance).toHaveLength(1);
    expect(res.suggestedGuidance[0].target).toBe("surface:readme");
  });
});
