import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runStaticScan } from "../src/scanner/static-scanner.js";
import { createDefaultConfig, resolveStaticScanOptions } from "../src/workspace/config.js";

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
  it("reports rhythm and advisory flags without counting frontmatter or fenced code as prose", async () => {
    const repo = await makeTempRepo();
    const config = createDefaultConfig();
    config.lint = { coldOpenJargon: [".vd", "*BAC"], maxParagraphWords: 5 };
    await writeFile(path.join(repo, "README.md"), [
      "---", "description: What to do with .vd", "---", "# Project", "",
      "Because *BAC can't wait.", "",
      "Because this follows from two core reasons:", "",
      "Because it works.", "",
      "```text", "Because it obtains.", "```",
    ].join("\n"));
    const snapshot = await runStaticScan(repo, "README.md", resolveStaticScanOptions(config));
    expect(snapshot.lintIssues.map(i => i.kind)).toEqual(["repeated-opener"]);
    expect(snapshot.proseTelemetry).toMatchObject({
      wordCount: 14,
      paragraphWordCounts: [4, 7, 3],
      maxParagraphWords: 7,
      contractionRatio: 1 / 14,
      repeatedOpeners: [{ opener: "Because", count: 3, lines: [6, 8, 10] }],
    });
    expect(snapshot.proseTelemetry?.sentenceLengthStdDev).toBeCloseTo(Math.sqrt(26 / 9));
    expect(snapshot.proseTelemetry?.advisoryFlags.map(({ kind, line }) => [kind, line])).toEqual(
      expect.arrayContaining([
        ["verbless-wh-description", 2], ["cold-open-jargon", 2], ["cold-open-jargon", 6],
        ["enumerative-lead-in", 8], ["formal-logic-verb", 8], ["dense-paragraph", 8],
      ]),
    );
    expect(snapshot.proseTelemetry?.advisoryFlags).toHaveLength(6);
  });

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

    const snapshot = await runStaticScan(repo, "README.md", { forbidEmDash: true });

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

  it("ignores site-root-relative links while still flagging broken relative links", async () => {
    const repo = await makeTempRepo();
    await mkdir(path.join(repo, "docs"), { recursive: true });
    await writeFile(
      path.join(repo, "docs", "intro.md"),
      [
        "# Introduction",
        "",
        "See [Quickstart](/docs/quickstart), [CLI](/docs/reference/cli/run#flags), and [Missing](./missing.md).",
      ].join("\n"),
      "utf8",
    );

    const snapshot = await runStaticScan(repo, "docs/intro.md");
    const broken = snapshot.lintIssues.filter((i) => i.kind === "broken-link");
    expect(broken).toHaveLength(1);
    expect(broken[0]?.detail).toBe("./missing.md");
  });

  it("scopes markdownDocs inventory using configured scan include and exclude patterns", async () => {
    const repo = await makeTempRepo();
    await mkdir(path.join(repo, "packages", "site", "content", "guides"), { recursive: true });
    await mkdir(path.join(repo, "packages", "site", "content", "internal"), { recursive: true });
    await mkdir(path.join(repo, "docs", "research"), { recursive: true });

    await writeFile(
      path.join(repo, "packages", "site", "content", "intro.md"),
      "# Intro\n",
      "utf8",
    );
    await writeFile(
      path.join(repo, "packages", "site", "content", "guides", "setup.mdx"),
      "# Setup\n",
      "utf8",
    );
    await writeFile(
      path.join(repo, "packages", "site", "content", "internal", "draft.md"),
      "# Draft\n",
      "utf8",
    );
    await writeFile(
      path.join(repo, "docs", "research", "secret.md"),
      "# Secret\n",
      "utf8",
    );

    const cfg = createDefaultConfig();
    cfg.scan = {
      include: ["packages/site/content"],
      exclude: ["packages/site/content/internal/**"],
    };

    const snapshot = await runStaticScan(
      repo,
      "packages/site/content/intro.md",
      resolveStaticScanOptions(cfg),
    );

    expect(snapshot.markdownDocs.map((d) => d.path)).toEqual([
      "packages/site/content/guides/setup.mdx",
      "packages/site/content/intro.md",
    ]);
  });
});

it("flags configured heading checks and adjacent openers outside fences", async () => {
  const repo = await makeTempRepo();
  const draft = [
    "# SQL.", "# SQLish...", "# Using `SQL`",
    "One thing.", "", "One more.", "", "One last.",
    "", "Other.", "", "One again.", "",
    "```", "# SQL.", "One code.", "One code.", "One code.", "```",
  ].join("\n");
  const scan = await runStaticScan(repo, "README.md", {
    forbidHeadingTrailingPeriod: true, headingKeywords: ["SQL"],
  }, draft);
  expect(scan.lintIssues.map(i => i.kind).sort()).toEqual([
    "heading-trailing-period", "repeated-opener", "unformatted-keyword-heading",
  ]);
});

it.each([
  ["sibling openings across body blocks", "## A\n\nGenerates one.\n\n```js\ncode\n```\n\n### Child\n\nOther text.\n\n## B\n\nGenerates two.\n\n- Item\n\n## C\n\nGenerates three.", 1],
  ["adjacent subsection openings", "## A\n\nRun first.\n\nOther prose.\n\n## B\n\nRun second.\n\n## C\n\nRun third.", 1],
  ["sibling list items with children", "- Run first\n  - Child\n- Run second\n- Run third", 1],
  ["non-adjacent paragraph repeats", "Run first.\n\nOther words.\n\nRun second.\n\nDifferent words.\n\nRun third.", 0],
  ["fenced interruption", "Run first.\n\nRun second.\n\n~~~\nRun code.\n~~~\n\nRun third.", 0],
])("checks repeated openers in %s", async (_label, draft, count) => {
  const repo = await makeTempRepo();
  const result = await runStaticScan(repo, "README.md", {}, draft);
  expect(result.lintIssues.filter(issue => issue.kind === "repeated-opener")).toHaveLength(count);
  if (_label === "non-adjacent paragraph repeats") {
    expect(result.proseTelemetry?.repeatedOpeners).toContainEqual(expect.objectContaining({ opener: "Run", count: 3 }));
  }
});
