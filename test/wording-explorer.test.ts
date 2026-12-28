import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { exploreWording, loadExploration, matchesExploredText } from "../src/roles/wording-explorer.js";
import type { LlmClient, LlmRequest } from "../src/types.js";
import { createDefaultConfig } from "../src/workspace/config.js";

describe("exploreWording", () => {
  it("works unanchored without a doc on disk, preserves proposals intact, anonymizes before ranking, flags when a cold challenger wins, and persists ranked options", async () => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-wording-unanchored-"));
    try {
      await mkdir(path.join(repoRoot, ".proser/surfaces"), { recursive: true });
      await writeFile(path.join(repoRoot, ".proser/PRODUCT.md"), "# Product\nFast SQL policy engine.\n");
      await writeFile(path.join(repoRoot, ".proser/TASTE.md"), "# Taste\nDirect engineering prose.\n");
      await writeFile(path.join(repoRoot, ".proser/WRITER.md"), "# Writer\nLead with mechanism.\n");
      await writeFile(path.join(repoRoot, ".proser/REVIEW.md"), "# Review\nPenalize slogans.\n");
      await writeFile(path.join(repoRoot, ".proser/surfaces/landing.md"), "# Landing\nConcrete proof early.\n");
      await mkdir(path.join(repoRoot, ".proser/state"));
      await writeFile(
        path.join(repoRoot, ".proser/state/shadow-rubric.json"),
        JSON.stringify([
          {
            id: "no-hype",
            title: "Avoid generic hype",
            status: "active",
            evidenceCount: 3,
            confidence: 0.9,
            rule: "Cut abstract marketing claims.",
            updatedAt: "2026-12-10",
          },
        ]),
      );

      const requests: LlmRequest[] = [];
      const proposal = "Unlock effortless authorization across modern teams.";
      const challenger1 = "Compile authorization rules directly into parameterized SQL queries.";
      const challenger2 = "Push policy checks into the database query plan instead of middleware.";

      const llm: LlmClient = {
        async complete(request) {
          requests.push(request);
          const toolNames = (request.tools ?? []).map((t) => t.name);
          if (toolNames.includes("submit_wording_options")) {
            return {
              text: "",
              stopReason: "toolUse",
              toolCalls: [{
                id: "gen",
                name: "submit_wording_options",
                arguments: {
                  options: [requests.filter(r => r.role === "writer").length === 1 ? { angle: "mechanism-first", text: challenger1 } : { angle: "architecture-contrast", text: challenger2 }],
                },
              }],
            };
          }
          if (toolNames.includes("submit_wording_ranking")) {
            const prompt = String(request.messages[0].content);
            // Verify blind anonymization: no provenance labels leaked to ranker
            expect(prompt).not.toContain("editorial_proposal");
            expect(prompt).not.toContain("cold_challenger");
            expect(prompt).not.toContain("Editorial proposal");
            expect(prompt).toContain("Option 1");
            expect(prompt).toContain("Option 2");
            expect(prompt).toContain("Option 3");
            // Shadow rubric & REVIEW.md should reach the reviewer
            expect(request.systemPrompt).toContain("Cut abstract marketing claims.");
            expect(request.systemPrompt).toContain("Penalize slogans.");

            // Because we pass a reversing shuffle below, order is [challenger2, challenger1, proposal]
            return {
              text: "",
              stopReason: "toolUse",
              toolCalls: [{
                id: "rank",
                name: "submit_wording_ranking",
                arguments: {
                  rankings: [
                    {
                      option: 2,
                      pillars: { altitude: 5, voice_anti_slop: 5, grounding: 5, concision: 5 },
                      tradeoff: "Names the exact mechanism in 9 words.",
                      notes: [],
                    },
                    {
                      option: 1,
                      pillars: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                      tradeoff: "Clear contrast with middleware.",
                      notes: ["Slightly longer than Option 2."],
                    },
                    {
                      option: 3,
                      pillars: { altitude: 2, voice_anti_slop: 2, grounding: 2, concision: 3 },
                      tradeoff: "Generic marketing opener.",
                      notes: ["Uses vague 'unlock effortless' phrasing.", "No concrete mechanism."],
                    },
                  ],
                },
              }],
            };
          }
          if (toolNames.includes("submit_pairwise_review")) {
            const prompt = String(request.messages[0].content);
            const aIsMechanism = prompt.split("Option B:")[0]?.includes(challenger1);
            return {
              text: "",
              stopReason: "toolUse",
              toolCalls: [{
                id: "pair",
                name: "submit_pairwise_review",
                arguments: {
                  winner: aIsMechanism ? "A" : "B",
                  scoresA: aIsMechanism
                    ? { altitude: 5, voice_anti_slop: 5, grounding: 5, concision: 5 }
                    : { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                  scoresB: aIsMechanism
                    ? { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 }
                    : { altitude: 5, voice_anti_slop: 5, grounding: 5, concision: 5 },
                  rationale: "Direct SQL compilation is tighter and more concrete.",
                  remainingDefects: [],
                },
              }],
            };
          }
          throw new Error(`Unexpected LLM call: ${toolNames.join(",")}`);
        },
      };

      const config = createDefaultConfig();
      config.defaults = { provider: "mock", model: "mock" };

      const result = await exploreWording({
        repoRoot,
        config,
        llm,
        goal: "Write a sharp one-line hero tagline.",
        proposals: [proposal],
        surface: "landing",
        context: "Hero headline above the fold.",
        count: 2,
        shuffle: (items) => [...items].reverse(),
      });

      const writers = requests.filter((request) => request.role === "writer");
      expect(writers).toHaveLength(2);
      expect(writers[0].messages[0].content).toContain(proposal);
      expect(writers[1].messages[0].content).not.toContain(proposal);
      expect(writers[1].messages[0].content).not.toContain("Existing draft clues");
      expect(writers[1].systemPrompt).not.toContain("Existing draft proposals");
      expect(writers[1].messages[0].content).toContain("Write a sharp one-line hero tagline.");

      expect(result.doc).toBeUndefined();
      expect(result.surface).toBe("landing");
      expect(result.coldChallengerOutscoredEditorial).toBe(true);
      expect(result.closeCall).toBe(false);
      expect(result.ranked).toHaveLength(3);
      expect(result.ranked[0]).toMatchObject({
        rank: 1,
        source: "cold_challenger",
        text: challenger1,
        average: 5,
      });
      expect(result.ranked[2]).toMatchObject({
        rank: 3,
        source: "editorial_proposal",
        text: proposal,
      });

      // Verify zero disk mutations: no state.json, no snapshots, no new markdown files
      const proserEntries = (await readdir(path.join(repoRoot, ".proser"))).sort();
      expect(proserEntries).toEqual([
        "PRODUCT.md",
        "REVIEW.md",
        "TASTE.md",
        "WRITER.md",
        "state",
        "surfaces",
      ]);
      expect(JSON.parse(await readFile(path.join(repoRoot, ".proser/state/explorations/unanchored", result.exploreId + ".json"), "utf8")).ranked).toEqual(result.ranked);
      expect((await loadExploration(repoRoot, result.exploreId, "README.md"))?.ranked).toEqual(result.ranked);
      expect(await loadExploration(repoRoot, "../escape", "README.md")).toBeUndefined();
      const folder = path.join(repoRoot, ".proser/state/explorations/unanchored");
      await symlink(path.join(folder, result.exploreId + ".json"), path.join(folder, "alias.json"));
      expect(await loadExploration(repoRoot, "alias", "README.md")).toBeUndefined();
      for (const [id, record] of [
        ["null-doc", { doc: null, ranked: [{ rank: 1, text: "Option" }] }],
        ["bad-rank", { ranked: [{ rank: "1", text: "Option" }] }],
        ["bad-text", { ranked: [{ rank: 1, text: null }] }],
      ] as const) {
        await writeFile(path.join(folder, id + ".json"), JSON.stringify({ id, ...record }));
        expect(await loadExploration(repoRoot, id, "README.md")).toBeUndefined();
      }
      const customFolder = path.join(repoRoot, ".proser/state/explorations/custom");
      await mkdir(customFolder);
      await writeFile(path.join(customFolder, "custom-id.json"), JSON.stringify({ id: "custom-id", doc: "README.md", ranked: [{ rank: 1, text: "Custom wording" }] }));
      expect(await matchesExploredText(repoRoot, "README.md", "Custom wording", "custom")).toBe(true);
      expect(await matchesExploredText(repoRoot, "README.md", "Custom wording", "other")).toBe(false);
      expect(await matchesExploredText(repoRoot, "README.md", result.ranked[0].text, "other")).toBe(true);
      expect(await matchesExploredText(repoRoot, "README.md", "Option", "other")).toBe(false);
      const rootEntries = (await readdir(repoRoot)).sort();
      expect(rootEntries).toEqual([".proser"]);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it("loads anchored doc excerpt and bound plan, marks closeCall when position-swapped passes disagree, and leaves target doc untouched", async () => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-wording-anchored-"));
    try {
      await mkdir(path.join(repoRoot, ".proser/plans"), { recursive: true });
      const originalDoc = "# Product\n\nOpening line.\n\n## Architecture\n\nExisting architecture paragraph.\n\n## Next\n\nFooter.\n";
      await writeFile(path.join(repoRoot, "README.md"), originalDoc);
      await writeFile(path.join(repoRoot, ".proser/plans/readme.plan.md"), "## Locked invariants\n- Reader: backend engineers\n");

      let sawSectionExcerpt = false;
      let sawBoundPlan = false;
      let sawFrozenBlock = false;
      const llm: LlmClient = {
        async complete(request) {
          const toolNames = (request.tools ?? []).map((t) => t.name);
          const prompt = String(request.messages[0].content);
          if (toolNames.includes("submit_wording_options")) {
            if (prompt.includes("Existing architecture paragraph.")) sawSectionExcerpt = true;
            if (prompt.includes("Reader: backend engineers")) sawBoundPlan = true;
            if (prompt.includes("Frozen preceding context:") && prompt.includes("Target passage:\nExisting architecture paragraph.") && prompt.includes("Frozen following context:")) sawFrozenBlock = true;
            return {
              text: "",
              stopReason: "toolUse",
              toolCalls: [{
                id: "gen",
                name: "submit_wording_options",
                arguments: {
                  options: [prompt.includes("Challenge incumbent") ? { angle: "a1", text: "The compiler lowers policies into SQL predicates at query time." } : { angle: "a2", text: "Policies execute inside Postgres as generated SQL filters." }],
                },
              }],
            };
          }
          if (toolNames.includes("submit_wording_ranking")) {
            return {
              text: "",
              stopReason: "toolUse",
              toolCalls: [{
                id: "rank",
                name: "submit_wording_ranking",
                arguments: {
                  rankings: [
                    {
                      option: 1,
                      pillars: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                      tradeoff: "Emphasizes query-time lowering.",
                      notes: [],
                    },
                    {
                      option: 2,
                      pillars: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                      tradeoff: "Names Postgres directly.",
                      notes: [],
                    },
                  ],
                },
              }],
            };
          }
          if (toolNames.includes("submit_pairwise_review")) {
            // Always pick slot A -> forward picks A, swapped picks A (inverted -> B) => close call!
            return {
              text: "",
              stopReason: "toolUse",
              toolCalls: [{
                id: "pair",
                name: "submit_pairwise_review",
                arguments: {
                  winner: "A",
                  scoresA: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                  scoresB: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                  rationale: "Slot A felt slightly tighter.",
                  remainingDefects: [],
                },
              }],
            };
          }
          throw new Error(`Unexpected call: ${toolNames.join(",")}`);
        },
      };

      const config = createDefaultConfig();
      config.defaults = { provider: "mock", model: "mock" };
      config.docs = {
        readme: { target: "README.md", surface: "readme", plan: ".proser/plans/readme.plan.md" },
      };

      const result = await exploreWording({
        repoRoot,
        config,
        llm,
        goal: "Tighten the Architecture opening sentence.",
        doc: "README.md",
        section: "Architecture",
        count: 2,
        shuffle: (items) => [...items],
      });

      expect(sawSectionExcerpt).toBe(true);
      expect(sawBoundPlan).toBe(true);
      expect(result.doc).toBe("README.md");
      expect(result.section).toBe("Architecture");
      expect(await loadExploration(repoRoot, result.exploreId, "OTHER.md")).toBeUndefined();
      expect((await loadExploration(repoRoot, result.exploreId, "README.md"))?.ranked).toEqual(result.ranked);
      expect(result.closeCall).toBe(true);
      expect(result.coldChallengerOutscoredEditorial).toBe(false);
      const blockResult = await exploreWording({
        repoRoot, config, llm, goal: "Tighten the paragraph.", doc: "README.md", block: "2.1",
        count: 2, shuffle: (items) => [...items],
      });
      expect(blockResult.block).toBe("2.1");
      expect(sawFrozenBlock).toBe(true);
      expect(await readFile(path.join(repoRoot, "README.md"), "utf8")).toBe(originalDoc);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});
