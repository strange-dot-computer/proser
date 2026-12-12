import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runStaticScan } from "../src/scanner/static-scanner.js";

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "proser-scan-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("runStaticScan", () => {
  it("extracts package metadata, doc anchors, and flags broken links, em dashes, and duplicate headings", async () => {
    const repo = await makeTempRepo();
    await mkdir(path.join(repo, "docs"), { recursive: true });
    await writeFile(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "demo-tool", description: "Demo CLI", bin: { demo: "./cli.js" } }),
      "utf8",
    );
    await writeFile(
      path.join(repo, "docs", "setup.md"),
      "# Setup Guide\n\n## Local Mode\n\nRun locally.\n",
      "utf8",
    );
    await writeFile(
      path.join(repo, "README.md"),
      [
        "# Demo Tool",
        "",
        "See [Setup](./docs/setup.md#local-mode) and [Missing](./docs/nope.md) and [Bad Anchor](./docs/setup.md#missing-anchor).",
        "",
        "## Overview",
        "",
        "Fast tool \u2014 zero config.",
        "",
        "## Overview",
        "",
        "Duplicate section.",
      ].join("\n"),
      "utf8",
    );

    const snapshot = await runStaticScan(repo, "README.md");

    expect(snapshot.packageMeta?.name).toBe("demo-tool");
    expect(snapshot.markdownDocs.find((d) => d.path === "docs/setup.md")?.anchors).toContain(
      "local-mode",
    );
    expect(snapshot.lintIssues.filter((i) => i.kind === "broken-link")).toHaveLength(2);
    expect(snapshot.lintIssues.filter((i) => i.kind === "em-dash")).toHaveLength(1);
    expect(snapshot.lintIssues.filter((i) => i.kind === "duplicate-heading")).toHaveLength(1);
  });

  it("flags configured bannedPatterns in prose outside fenced code blocks", async () => {
    const repo = await makeTempRepo();
    await writeFile(
      path.join(repo, "README.md"),
      [
        "# Demo Tool",
        "",
        "This example disables authentication for a trusted network.",
        "",
        "```sh",
        "# for a trusted network inside a code block is ignored",
        "demo start",
        "```",
      ].join("\n"),
      "utf8",
    );

    const snapshot = await runStaticScan(repo, "README.md", {
      bannedPatterns: ["for a trusted network", "/this example disables/i"],
    });

    const banned = snapshot.lintIssues.filter((i) => i.kind === "banned-pattern");
    expect(banned).toHaveLength(2);
    expect(banned.every((i) => i.line === 3)).toBe(true);
  });
});
