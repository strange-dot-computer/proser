import { describe, expect, it } from "vitest";
import {
  extractSectionContext,
  parseMarkdownSections,
  spliceSection,
} from "../src/markdown/sections.js";

const SAMPLE_DOC = `# Proser

Intro paragraph before any H2.

## Installation

Install with pnpm:

\`\`\`bash
pnpm add -g proser
\`\`\`

## Quickstart

Run \`proser init\` to create \`.proser/\`.

## Architecture

Proser separates planning from prose compilation.
`;

describe("markdown section parser and splicer", () => {
  it("replaces the opening while preserving CRLF frontmatter and the exact H2 suffix", () => {
    const frontmatter = "---\r\ntitle: Start\r\n---\r\n";
    const suffix = "## First\r\n\r\nKeep this.  \r\n\r\n\r\n## Second\r\nUnchanged";
    const doc = frontmatter + "\r\nOld lead.\r\n\r\n~~~md\r\n## Example\r\n~~~\r\n\r\n" + suffix;
    expect(extractSectionContext(doc, "Opening")).toMatchObject({
      found: true, before: frontmatter, after: expect.stringContaining("## Second"),
    });
    expect(spliceSection(doc, "__lead__", "New lead.")).toBe(
      frontmatter + "\r\nNew lead.\r\n\r\n" + suffix,
    );
    expect(spliceSection("Old lead.", "lead", "New lead.")).toBe("New lead.\n");
  });

  it("parses preamble and H2 sections preserving exact text", () => {
    const parsed = parseMarkdownSections(SAMPLE_DOC);
    expect(parsed.preamble).toContain("# Proser");
    expect(parsed.sections.map((s) => s.heading)).toEqual([
      "Installation",
      "Quickstart",
      "Architecture",
    ]);
  });

  it("extracts frozen neighbor context without including the target section body", () => {
    const ctx = extractSectionContext(SAMPLE_DOC, "Quickstart");
    expect(ctx.before).toContain("## Installation");
    expect(ctx.after).toContain("## Architecture");
    expect(ctx.before).not.toContain("proser init");
    expect(ctx.after).not.toContain("proser init");
  });

  it("splices a newly synthesized H2 section while preserving untouched sections byte-for-byte", () => {
    const replacement =
      "## Quickstart\n\nInitialize with `proser init README.md` and run `proser revise`.\n";
    const updated = spliceSection(SAMPLE_DOC, "Quickstart", replacement);

    expect(updated).toContain(
      "## Installation\n\nInstall with pnpm:\n\n```bash\npnpm add -g proser\n```\n",
    );
    expect(updated).toContain(
      "## Architecture\n\nProser separates planning from prose compilation.\n",
    );
    expect(updated).toContain("Initialize with `proser init README.md`");
    expect(updated).not.toContain("Run `proser init` to create `.proser/`.");
  });

  it("normalizes leading markdown heading hashes in targetSection without duplicating the section", () => {
    const ctx = extractSectionContext(SAMPLE_DOC, "## Quickstart");
    expect(ctx.found).toBe(true);
    expect(ctx.targetHeading).toBe("Quickstart");

    const updated = spliceSection(
      SAMPLE_DOC,
      "## Quickstart",
      "## Quickstart\n\nUpdated quickstart body.\n",
    );
    const matches = updated.match(/^## Quickstart$/gm) ?? [];
    expect(matches).toHaveLength(1);
    expect(updated).toContain("Updated quickstart body.");
    expect(updated).not.toContain("Run `proser init` to create `.proser/`.");
  });
});
