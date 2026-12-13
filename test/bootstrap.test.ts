import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { bootstrapWorkspace } from "../src/roles/bootstrap.js";
import type { LlmClient } from "../src/types.js";
import { loadConfig } from "../src/workspace/config.js";

it("discovers repository docs and plans, previews writes, and preserves existing guides and config", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-bootstrap-"));
  try {
    await mkdir(path.join(repoRoot, "docs/internal"), { recursive: true });
    await mkdir(path.join(repoRoot, ".proser"));
    await writeFile(path.join(repoRoot, "README.md"), "# Demo product");
    await writeFile(path.join(repoRoot, "AGENTS.md"), "Define the workspace vocabulary.");
    await writeFile(path.join(repoRoot, "documentation.mjs"), "export default { nav: ['docs/start'] }");
    await writeFile(path.join(repoRoot, "docs/start.md"), "# Getting started");
    await writeFile(path.join(repoRoot, "docs/internal/start.plan.md"), "## Active angle\nUse the start guide.");
    await writeFile(path.join(repoRoot, ".proser/TASTE.md"), "Human taste.\n");
    await writeFile(path.join(repoRoot, ".proser/config.json"), JSON.stringify({
      defaults: { provider: "mock", model: "mock" },
      docs: { manual: { target: "docs/start.md", surface: "landing", description: "Human description" } },
    }));
    const llm: LlmClient = {
      async complete(request) {
        expect(request.messages[0].content).toContain("documentation.mjs");
        expect(request.messages[0].content).toContain("Define the workspace vocabulary.");
        expect(request.messages[0].content).toContain("Use the start guide.");
        return {
          text: "",
          stopReason: "toolUse",
          toolCalls: [{
            id: "guides", name: "submit_workspace_guides",
            arguments: { product: "# Product\nFor engineers.", plans: "# Briefs\nKeep them in docs/internal.", editorial: "# Editorial\nLead with the job.", taste: "Generated taste." },
          }],
        };
      },
    };
    const config = await loadConfig(repoRoot);
    const preview = await bootstrapWorkspace({ repoRoot, config, llm, dryRun: true });
    expect(preview.files).toContain(".proser/PRODUCT.md");
    await expect(readFile(path.join(repoRoot, ".proser/PRODUCT.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await loadConfig(repoRoot)).docs.manual.plan).toBeUndefined();
    const result = await bootstrapWorkspace({ repoRoot, config, llm });
    expect(result.docs).toMatchObject({
      manual: { target: "docs/start.md", surface: "landing", description: "Human description", plan: "docs/internal/start.plan.md" },
      readme: { target: "README.md" },
    });
    expect(Object.values(result.docs)).toHaveLength(2);
    expect(await loadConfig(repoRoot)).toMatchObject({ defaults: { provider: "mock", model: "mock" }, docs: result.docs });
    expect(await readFile(path.join(repoRoot, ".proser/TASTE.md"), "utf8")).toBe("Human taste.\n");
    expect(await readFile(path.join(repoRoot, ".proser/PLANS.md"), "utf8")).toContain("docs/internal");
    const canonical = path.join(repoRoot, ".proser/EDITORIAL.md");
    const legacy = path.join(repoRoot, ".proser/CURATOR.md");
    expect(await readFile(canonical, "utf8")).toContain("Lead with the job.");
    await rename(canonical, legacy);
    await bootstrapWorkspace({ repoRoot, config, llm });
    await expect(readFile(canonical)).rejects.toMatchObject({ code: "ENOENT" });
    await bootstrapWorkspace({ repoRoot, config, llm, overwrite: true });
    expect(await readFile(canonical, "utf8")).toContain("Lead with the job.");
    expect(await readFile(legacy, "utf8")).toContain("Lead with the job.");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

it("uses LLM-returned documents and scan exclusions while validating real repo files and preserving user scan rules", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-bootstrap-llm-"));
  try {
    await mkdir(path.join(repoRoot, "packages/site/src/content/documentation"), { recursive: true });
    await mkdir(path.join(repoRoot, "packages/site/src/pages"), { recursive: true });
    await mkdir(path.join(repoRoot, "packages/site/docs/internal/guides"), { recursive: true });
    await mkdir(path.join(repoRoot, "docs/research"), { recursive: true });
    await mkdir(path.join(repoRoot, ".proser"), { recursive: true });
    await writeFile(path.join(repoRoot, "README.md"), "# Monorepo");
    await writeFile(path.join(repoRoot, "packages/site/src/content/documentation/overview.md"), "# Overview");
    await writeFile(path.join(repoRoot, "packages/site/docs/internal/guides/overview.plan.md"), "## Active angle\nExplain the monorepo.");
    await writeFile(path.join(repoRoot, "docs/research/notes.md"), "# Raw notes");
    await writeFile(path.join(repoRoot, ".proser/PRODUCT.md"), "Existing product.\n");
    await writeFile(path.join(repoRoot, ".proser/PLANS.md"), "Existing plans.\n");
    await writeFile(path.join(repoRoot, ".proser/EDITORIAL.md"), "Existing editorial.\n");
    await writeFile(path.join(repoRoot, ".proser/TASTE.md"), "Existing taste.\n");
    await writeFile(path.join(repoRoot, ".proser/config.json"), JSON.stringify({
      defaults: { provider: "mock", model: "mock" },
      docs: {},
      scan: { exclude: ["custom/archive/**"] },
    }));

    let llmCalls = 0;
    const llm: LlmClient = {
      async complete(request) {
        llmCalls += 1;
        const payload = JSON.parse(request.messages[0].content as string);
        expect(payload.inventory).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              dir: "packages/site/src/content/documentation",
              count: 1,
            }),
            expect.objectContaining({
              dir: "docs/research",
              count: 1,
            }),
          ]),
        );
        return {
          text: "",
          stopReason: "toolUse",
          toolCalls: [{
            id: "guides",
            name: "submit_workspace_guides",
            arguments: {
              documents: [
                {
                  slug: "site-overview",
                  target: "packages/site/src/content/documentation/overview.md",
                  surface: "guide",
                  plan: "packages/site/docs/internal/guides/overview.plan.md",
                },
                {
                  target: "docs/hallucinated.md",
                  surface: "guide",
                },
                {
                  target: "../outside.md",
                  surface: "guide",
                },
                {
                  target: "README.md",
                  plan: "docs/nonexistent-plan.md",
                },
              ],
              scan: {
                include: ["packages/site/src/content/documentation/**"],
                exclude: ["docs/research/**"],
              },
            },
          }],
        };
      },
    };

    // Even though all guides exist, config.docs is empty so discovery runs without regenerating guides.
    const config = await loadConfig(repoRoot);
    const result = await bootstrapWorkspace({ repoRoot, config, llm });
    expect(llmCalls).toBe(1);
    expect(result.files).toEqual([]);
    expect(result.docs).toEqual({
      "site-overview": {
        target: "packages/site/src/content/documentation/overview.md",
        surface: "guide",
        plan: "packages/site/docs/internal/guides/overview.plan.md",
      },
      readme: {
        target: "README.md",
        surface: "readme",
      },
    });
    // Preserved user scan.exclude when overwrite is false, while merging missing scan.include.
    const saved = await loadConfig(repoRoot);
    expect(saved.scan).toEqual({
      include: ["packages/site/src/content/documentation/**"],
      exclude: ["custom/archive/**"],
    });
    expect(await readFile(path.join(repoRoot, ".proser/TASTE.md"), "utf8")).toBe("Existing taste.\n");

    // With overwrite: true, scan rules from LLM replace existing scan rules.
    const overwriteLlm: LlmClient = {
      async complete() {
        return {
          text: "",
          stopReason: "toolUse",
          toolCalls: [{
            id: "guides-overwrite",
            name: "submit_workspace_guides",
            arguments: {
              product: "# Product",
              plans: "# Plans",
              editorial: "# Editorial",
              taste: "# Taste",
              documents: [{ target: "README.md" }],
              scan: { exclude: ["docs/research/**"] },
            },
          }],
        };
      },
    };
    await bootstrapWorkspace({ repoRoot, config: saved, llm: overwriteLlm, overwrite: true });
    expect((await loadConfig(repoRoot)).scan).toEqual({ exclude: ["docs/research/**"] });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

it("falls back to non-root-anchored monorepo discovery when LLM omits documents", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-bootstrap-fallback-"));
  try {
    await mkdir(path.join(repoRoot, "packages/site/src/content/documentation"), { recursive: true });
    await mkdir(path.join(repoRoot, "packages/site/src/pages"), { recursive: true });
    await mkdir(path.join(repoRoot, "packages/site/docs/internal/guides"), { recursive: true });
    await mkdir(path.join(repoRoot, "packages/site/docs/research"), { recursive: true });
    await mkdir(path.join(repoRoot, "docs/core-tech/benchmarks"), { recursive: true });
    await mkdir(path.join(repoRoot, ".proser"), { recursive: true });
    await writeFile(path.join(repoRoot, "packages/site/documentation.mjs"), "const base = '/docs'; export default [`${base}/getting-started`, 'custom-page'];");
    await writeFile(path.join(repoRoot, "packages/site/src/content/documentation/getting-started.md"), "# Getting started");
    await writeFile(path.join(repoRoot, "packages/site/src/pages/custom-page.mdx"), "# Custom page");
    await writeFile(path.join(repoRoot, "packages/site/docs/internal/guides/getting-started.plan.md"), "## Active angle\nStart fast.");
    await writeFile(path.join(repoRoot, "packages/site/docs/research/draft-study.md"), "# Research");
    await writeFile(path.join(repoRoot, "docs/core-tech/benchmarks/results.md"), "# Benchmarks");
    await writeFile(path.join(repoRoot, ".proser/config.json"), JSON.stringify({
      defaults: { provider: "mock", model: "mock" },
      docs: {},
    }));

    const llm: LlmClient = {
      async complete() {
        return {
          text: "",
          stopReason: "toolUse",
          toolCalls: [{
            id: "guides",
            name: "submit_workspace_guides",
            arguments: {
              product: "# Product",
              plans: "# Plans",
              editorial: "# Editorial",
              taste: "# Taste",
            },
          }],
        };
      },
    };

    const config = await loadConfig(repoRoot);
    const result = await bootstrapWorkspace({ repoRoot, config, llm });
    const targets = Object.values(result.docs).map((d) => d.target).sort();
    expect(targets).toEqual([
      "packages/site/src/content/documentation/getting-started.md",
      "packages/site/src/pages/custom-page.mdx",
    ]);
    const gettingStarted = Object.values(result.docs).find((d) => d.target.endsWith("getting-started.md"));
    expect(gettingStarted?.plan).toBe("packages/site/docs/internal/guides/getting-started.plan.md");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});
