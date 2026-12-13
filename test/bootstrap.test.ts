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
