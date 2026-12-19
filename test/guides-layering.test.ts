import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runIndependentDraft, runZeroContextWriter } from "../src/roles/writer.js";
import { runForkDrafter } from "../src/roles/fork-drafter.js";
import type { LlmRequest } from "../src/types.js";
import { createDefaultConfig, resolveLayeredGuides } from "../src/workspace/config.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("resolveLayeredGuides", () => {
  it("auto-discovers shared TASTE.md, per-agent EDITORIAL/WRITER/REVIEW, optional PLANS, and surface guides", async () => {
    const globalDir = await makeTempDir("proser-global-");
    const repo = await makeTempDir("proser-repo-");
    await mkdir(path.join(repo, ".proser", "surfaces"), { recursive: true });

    await writeFile(path.join(globalDir, "TASTE.md"), "Global taste: crisp peer tone.\n", "utf8");
    await writeFile(path.join(repo, "TASTE.md"), "Repo taste: never hedge AUTH_MODE.\n", "utf8");
    await writeFile(path.join(repo, ".proser", "EDITORIAL.md"), "Editorial: guard altitude.\n", "utf8");
    await writeFile(path.join(repo, ".proser", "WRITER.md"), "Writer: cut dead weight.\n", "utf8");
    await writeFile(path.join(repo, ".proser", "REVIEW.md"), "Review: flag passive fluff.\n", "utf8");
    await writeFile(path.join(repo, ".proser", "PLANS.md"), "Plans: terse bullets only.\n", "utf8");
    await writeFile(
      path.join(repo, ".proser", "surfaces", "readme.md"),
      "---\nname: readme-skill\ndescription: skill metadata\n---\n\n# README Surface\nLead with capability.\n",
      "utf8",
    );

    const guides = await resolveLayeredGuides(repo, createDefaultConfig(), "readme", {
      globalDir,
    });

    expect(guides.taste).toContain("Global taste: crisp peer tone.");
    expect(guides.taste).toContain("Repo taste: never hedge AUTH_MODE.");
    expect(guides.taste!.indexOf("Global taste")).toBeLessThan(
      guides.taste!.indexOf("Repo taste"),
    );

    expect(guides.editorial).toBe("Editorial: guard altitude.");
    expect(guides.writer).toBe("Writer: cut dead weight.");
    expect(guides.review).toBe("Review: flag passive fluff.");
    expect(guides.plan).toBe("Plans: terse bullets only.");
    expect(guides.surface).toContain("# README Surface");
    expect(guides.surface).not.toContain("name: readme-skill");
  });

  it("prefers canonical Editorial guides while loading legacy guide paths as a fallback", async () => {
    const globalDir = await makeTempDir("proser-global-");
    const repo = await makeTempDir("proser-repo-");
    await mkdir(path.join(repo, ".proser"));
    await writeFile(path.join(repo, ".proser/CURATOR.md"), "Legacy file.");
    await writeFile(path.join(repo, "legacy.md"), "Legacy configured guide.");
    const config = createDefaultConfig();
    config.guides = { curator: "legacy.md" };
    expect((await resolveLayeredGuides(repo, config, "guide", { globalDir })).editorial)
      .toBe("Legacy file.\n\nLegacy configured guide.");
    await writeFile(path.join(repo, ".proser/EDITORIAL.md"), "Canonical file.");
    await writeFile(path.join(repo, "canonical.md"), "Canonical configured guide.");
    config.guides.editorial = "canonical.md";
    expect((await resolveLayeredGuides(repo, config, "guide", { globalDir })).editorial)
      .toBe("Canonical file.\n\nCanonical configured guide.");
  });

  it("loads PRODUCT.md for each drafting path without reading a legacy exemplar into the prompt", async () => {
    const repoRoot = await makeTempDir("proser-product-");
    await mkdir(path.join(repoRoot, ".proser"));
    await writeFile(path.join(repoRoot, ".proser/PRODUCT.md"), "Product context token.");
    await writeFile(path.join(repoRoot, "example.md"), "Raw exemplar token.");
    const config = createDefaultConfig();
    config.defaults = { provider: "mock", model: "mock" };
    const docConfig = { target: "README.md", surface: "readme", exemplar: "example.md" } as const;
    expect((await resolveLayeredGuides(repoRoot, config, "readme")).product).toContain("Product context token.");
    const llm = {
      async complete(request: LlmRequest) {
        const input = JSON.stringify([request.systemPrompt, request.messages]);
        expect(input).toContain("Product context token.");
        expect(input).not.toContain("Raw exemplar token.");
        if (request.tools?.some(({ name }) => name === "submit_draft_options")) {
          return {
            text: "", stopReason: "toolUse", toolCalls: [{
              id: "drafts", name: "submit_draft_options", arguments: {
                options: [{ angle: "One", markdown: "# First" }, { angle: "Two", markdown: "# Second" }],
              },
            }],
          };
        }
        return { text: "# Draft", stopReason: "stop", toolCalls: [] };
      },
    };
    await runZeroContextWriter({ repoRoot, config, docConfig, docSlug: "readme", llm, dryRun: true });
    await runIndependentDraft({ repoRoot, config, docConfig, llm, blindToCurrentDoc: true });
    await runForkDrafter({
      repoRoot, config, docConfig, direction: "Start with the reader's job.", messages: [],
      async complete(messages) {
        return llm.complete({ role: "planner", provider: "mock", model: "mock", reasoning: "none", messages });
      },
    });
  });

  it("supports array paths in config.guides without dropping earlier layers", async () => {
    const globalDir = await makeTempDir("proser-global-arr-");
    const repo = await makeTempDir("proser-repo-arr-");

    await writeFile(path.join(repo, "voice-a.md"), "Voice A: concrete examples.", "utf8");
    await writeFile(path.join(repo, "voice-b.md"), "Voice B: zero slogans.", "utf8");

    const cfg = createDefaultConfig();
    cfg.guides = {
      taste: ["voice-a.md", "voice-b.md"],
    };

    const guides = await resolveLayeredGuides(repo, cfg, "guide", { globalDir });
    expect(guides.taste).toContain("Voice A: concrete examples.");
    expect(guides.taste).toContain("Voice B: zero slogans.");
    expect(guides.taste!.indexOf("Voice A")).toBeLessThan(guides.taste!.indexOf("Voice B"));
  });
});
