export interface MarkdownSection {
  heading: string;
  normalizedHeading: string;
  startLine: number;
  endLine: number;
  content: string;
}

export interface ParsedMarkdownDoc {
  preamble: string;
  sections: MarkdownSection[];
}

export interface SectionContext {
  targetHeading: string;
  found: boolean;
  before: string;
  after: string;
}

export function stripHeadingPrefix(text: string): string {
  return text.trim().replace(/^#{1,6}\s+/, "").trim();
}

export function normalizeHeading(text: string): string {
  return stripHeadingPrefix(text).toLowerCase().replace(/\s+/g, " ");
}

export function parseMarkdownSections(markdown: string): ParsedMarkdownDoc {
  const lines = markdown.split("\n");
  const h2Indices: { line: number; heading: string }[] = [];

  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```|^~~~/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match) {
      h2Indices.push({ line: i, heading: match[1].trim() });
    }
  }

  if (h2Indices.length === 0) {
    return { preamble: markdown, sections: [] };
  }

  const preamble = lines.slice(0, h2Indices[0].line).join("\n");
  const sections: MarkdownSection[] = [];

  for (let i = 0; i < h2Indices.length; i++) {
    const startLine = h2Indices[i].line;
    const endLine = i + 1 < h2Indices.length ? h2Indices[i + 1].line : lines.length;
    sections.push({
      heading: h2Indices[i].heading,
      normalizedHeading: normalizeHeading(h2Indices[i].heading),
      startLine,
      endLine,
      content: lines.slice(startLine, endLine).join("\n"),
    });
  }

  return { preamble, sections };
}

export function extractSectionContext(
  markdown: string,
  targetHeading: string,
): SectionContext {
  const parsed = parseMarkdownSections(markdown);
  const normTarget = normalizeHeading(targetHeading);
  const cleanTarget = stripHeadingPrefix(targetHeading);
  const idx = parsed.sections.findIndex((s) => s.normalizedHeading === normTarget);

  if (idx === -1) {
    return {
      targetHeading: cleanTarget,
      found: false,
      before: markdown.trimEnd(),
      after: "",
    };
  }

  const beforeParts = [
    parsed.preamble.trimEnd(),
    ...parsed.sections.slice(0, idx).map((s) => s.content.trimEnd()),
  ].filter((part) => part.length > 0);

  const afterParts = parsed.sections
    .slice(idx + 1)
    .map((s) => s.content.trimEnd())
    .filter((part) => part.length > 0);

  return {
    targetHeading: parsed.sections[idx].heading,
    found: true,
    before: beforeParts.join("\n\n"),
    after: afterParts.join("\n\n"),
  };
}

export function spliceSection(
  markdown: string,
  targetHeading: string,
  replacementSection: string,
): string {
  const parsed = parseMarkdownSections(markdown);
  const normTarget = normalizeHeading(targetHeading);
  const cleanTarget = stripHeadingPrefix(targetHeading);
  const idx = parsed.sections.findIndex((s) => s.normalizedHeading === normTarget);

  const cleanReplacement = replacementSection.trim();
  const normalizedReplacement = cleanReplacement.startsWith("## ")
    ? cleanReplacement
    : `## ${cleanTarget}\n\n${cleanReplacement}`;

  if (idx === -1) {
    const base = markdown.trimEnd();
    return `${base}\n\n${normalizedReplacement}\n`;
  }

  const parts: string[] = [];
  if (parsed.preamble.trim().length > 0) {
    parts.push(parsed.preamble.trimEnd());
  }
  for (let i = 0; i < parsed.sections.length; i++) {
    if (i === idx) {
      parts.push(normalizedReplacement);
    } else {
      parts.push(parsed.sections[i].content.trimEnd());
    }
  }

  return `${parts.join("\n\n")}\n`;
}
