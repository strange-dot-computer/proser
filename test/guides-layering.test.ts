import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
  it("auto-discovers shared TASTE.md, per-agent CURATOR/WRITER/REVIEW, optional PLANS, and surface guides", async () => {
    const globalDir = await makeTempDir("proser-global-");
    const repo = await makeTempDir("proser-repo-");
    await mkdir(path.join(repo, ".proser", "surfaces"), { recursive: true });

    await writeFile(path.join(globalDir, "TASTE.md"), "Global taste: crisp peer tone.\n", "utf8");
    await writeFile(path.join(repo, "TASTE.md"), "Repo taste: never hedge AUTH_MODE.\n", "utf8");
    await writeFile(path.join(repo, ".proser", "CURATOR.md"), "Curator: guard altitude.\n", "utf8");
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

    expect(guides.curator).toBe("Curator: guard altitude.");
    expect(guides.writer).toBe("Writer: cut dead weight.");
    expect(guides.review).toBe("Review: flag passive fluff.");
    expect(guides.plan).toBe("Plans: terse bullets only.");
    expect(guides.surface).toContain("# README Surface");
    expect(guides.surface).not.toContain("name: readme-skill");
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
