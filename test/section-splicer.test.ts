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

it("splices an H3 without replacing its siblings", () => {
  const doc = "## Parent\n\n### First\n\nOld\n\n### Second\n\nKeep\n";
  expect(spliceSection(doc, "### First", "New")).toBe("## Parent\n\n### First\n\nNew\n\n### Second\n\nKeep\n");
});

it("matches spans across line endings and rejects missing or ambiguous passages", async () => {
  const { extractSpanContext, spliceSpan } = await import("../src/markdown/sections.js");
  const doc = "before\r\none\r\ntwo\r\nafter";
  expect(extractSpanContext(doc, "\none\ntwo\n")).toMatchObject({ found: true, startLine: 2, endLine: 3, matchCount: 1 });
  expect(spliceSpan(doc, "one\ntwo", "\nnew\n")).toBe("before\r\nnew\r\nafter");
  expect(extractSpanContext("x x", "x").matchCount).toBe(2);
  expect(() => spliceSpan("x x", "x", "y")).toThrow(/multiple/);
  expect(() => spliceSpan(doc, "missing", "y")).toThrow(/not found/);
});

it("assembles original block coordinates after deleting an earlier sibling", async () => {
  const { assembleBlockTree } = await import("../src/markdown/sections.js");
  const sources = { current: "## A\n\nfirst\n\nsecond\n\nthird\n", "2": "## B\n\nnew\n" };
  expect(assembleBlockTree({ sources, ops: [{ op: "delete", target: "1.1" }, { op: "replace", target: "1.3", with: "2:1.1" }] })).toBe("## A\n\nsecond\n\nnew\n");
  expect(() => assembleBlockTree({ sources, ops: [{ op: "delete", target: "1" }, { op: "delete", target: "1.1" }] })).toThrow(/overlap/i);
});

it("removes active angles while retaining structured invariants", async () => {
  const { extractPlanInvariants } = await import("../src/markdown/sections.js");
  expect(extractPlanInvariants("Intro\n\n## Active angle\n\nsecret\n\n## Locked invariants\n\nfacts\n")).toBe("Intro\n\n## Locked invariants\n\nfacts");
  expect(extractPlanInvariants("unstructured", { strict: true })).toBeNull();
  expect(extractPlanInvariants("## Active angle\n\nsecret")).toBeNull();
});

it("extracts leading mechanical blocks and trailing legal sections", async () => {
  const { extractMechanicalAnchors } = await import("../src/markdown/sections.js");
  const doc = "---\ntitle: X\n---\n\n<!-- note -->\n\n# Title\n\n## Body\n\nText\n\n## License\n\nMIT\n\n## Trademarks\n\nNames\n";
  const anchors = extractMechanicalAnchors(doc);
  expect(anchors.leading).toContain("<!-- note -->");
  expect(anchors.leading).toContain("title: X");
  expect(anchors.trailing).toBe("## License\n\nMIT\n\n## Trademarks\n\nNames\n");
});

it("numbers nested headings, fences and list items and assembles picks", async () => {
  const { assembleBlockTree, formatNumberedMarkdown, parseMarkdownBlocks, resolveBlockSpan } = await import("../src/markdown/sections.js");
  const current = "---\ntitle: X\n---\n\n# Title\n\nLead\n\n## Body\n\n### Nested\n\n- one\n- two\n\n~~~md\n# hidden\n~~~\n";
  expect(formatNumberedMarkdown(current)).toContain("[2.1.1.2] - two");
  expect(formatNumberedMarkdown(current)).toContain("[2.1.2] ~~~md\n# hidden");
  expect(resolveBlockSpan(parseMarkdownBlocks(current), "2.1.0..2.1.1").target).toBe("### Nested\n\n- one\n- two");
  expect(assembleBlockTree({ sources: { current }, pick: ["current:2.1.1.2", "current:2.1.1.1", "current:1"] })).toBe("---\ntitle: X\n---\n\n- two\n- one\n\n# Title\n\nLead\n");
});

it("respects heading depth, ambiguity, and H1 boundaries", () => {
  const doc = "## Setup\n\nParent\n\n### Setup\n\nChild\n\n# Next\n\nKeep\n";
  expect(extractSectionContext(doc, "Setup")).toMatchObject({ found: false, ambiguous: true });
  expect(extractSectionContext(doc, "### Setup")).toMatchObject({ found: true, headingLine: "### Setup", after: "# Next\n\nKeep" });
  expect(extractSectionContext(doc, "## Setup")).toMatchObject({ found: true, headingLine: "## Setup" });
  expect(() => spliceSection(doc, "Setup", "New")).toThrow(/prefix.*##.*###/i);
  const result = spliceSection(doc, "### Setup", "## Setup\n\nNew child");
  expect(result).toContain("### Setup\n\nNew child\n\n# Next");
  expect(result).not.toContain("### Setup\n\n## Setup");
});

it("addresses preambles, repeated H1 headings, tables and multiline HTML", async () => {
  const { formatNumberedMarkdown, extractBlockContext, spliceBlock } = await import("../src/markdown/sections.js");
  const doc = "Lead\r\n\r\n# First\r\n\r\nA | B\r\n--- | ---\r\n1 | 2\r\n\r\n<div>\r\n\r\n## hidden\r\n</div>\r\n\r\n# Second\r\n\r\nLead\r\n";
  expect(formatNumberedMarkdown(doc)).toContain("[2.1] A | B\r\n--- | ---\r\n1 | 2");
  expect(formatNumberedMarkdown(doc)).toContain("[2.2] <div>\r\n\r\n## hidden");
  expect(extractBlockContext(doc, "3.0").target).toBe("# Second");
  expect(extractBlockContext(doc, "3.0..1").target).toBe("# Second\r\n\r\nLead");
  expect(spliceBlock(doc, "3.1", "New")).toBe(doc.slice(0, -6) + "New\r\n");
  expect(() => extractBlockContext(doc, "4.1")).toThrow(/not found/);
});

it("moves original nodes and inserts beside a deleted node without shifting later targets", async () => {
  const { assembleBlockTree } = await import("../src/markdown/sections.js");
  const sources = { current: "## A\r\n\r\na\r\n\r\nb\r\n\r\nc\r\n" };
  expect(assembleBlockTree({ sources, ops: [
    { op: "delete", target: "1.1" },
    { op: "insert_after", target: "1.1", with_text: "first" },
    { op: "move", target: "1.3", before: "1.2" },
  ] })).toBe("## A\r\n\r\nfirst\r\n\r\nc\r\n\r\nb\r\n");
  expect(assembleBlockTree({ sources, ops: [
    { op: "replace", target: "1.2", with_text: "new" },
    { op: "insert_after", target: "1.1", with_text: "bridge" },
  ] })).toBe("## A\r\n\r\na\r\n\r\nbridge\r\n\r\nnew\r\n\r\nc\r\n");
  expect(() => assembleBlockTree({ sources, ops: [
    { op: "delete", target: "1" },
    { op: "insert_after", target: "1.2", with_text: "bad" },
  ] })).toThrow(/overlap/i);
});

it("preserves loose list separators and terminates output from an empty current document", async () => {
  const { assembleBlockTree } = await import("../src/markdown/blocks.js");
  expect(assembleBlockTree({ sources: { current: "# H\n\n- a\n\n- b\n" }, pick: ["current:1"] })).toBe("# H\n\n- a\n\n- b\n");
  expect(assembleBlockTree({ sources: { current: "", other: "# H" }, pick: ["other:1"] })).toBe("# H\n");
});

it("requires range endpoints to be siblings", async () => {
  const { parseMarkdownBlocks, resolveBlockSpan } = await import("../src/markdown/blocks.js");
  const tree = parseMarkdownBlocks("# One\n\nFirst\n\n# Two\n\nSecond\n");
  expect(() => resolveBlockSpan(tree, "1.1..2")).toThrow();
  expect(() => resolveBlockSpan(tree, "1.1..2.1")).toThrow(/parent/);
});

it("treats lazy blockquote continuation as one block", async () => {
  const { parseMarkdownBlocks } = await import("../src/markdown/blocks.js");
  const tree = parseMarkdownBlocks("# H\n\n> first\ncontinued\n");
  expect(tree.nodes.get("1.1")?.end).toBe("# H\n\n> first\ncontinued".length);
  expect(tree.nodes.has("1.2")).toBe(false);
});
