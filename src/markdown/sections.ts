export interface MarkdownSection {
  heading: string;
  normalizedHeading: string;
  startLine: number;
  endLine: number;
  content: string;
}

export interface ParsedMarkdownDoc {
  frontmatter: string;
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

export function splitFrontmatter(markdown: string): { frontmatter: string; body: string } {
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?^---[ \t]*(?:\r?\n|$)/m.exec(markdown);
  const prefix = frontmatter?.index === 0 ? frontmatter[0] : "";
  return { frontmatter: prefix, body: markdown.slice(prefix.length) };
}

export function readFrontmatterField(
  frontmatter: string,
  field: "title" | "route" | "description",
): { value: string; line: number } | undefined {
  const lines = frontmatter.split(/\r?\n/);
  const index = lines.findIndex((line) => line.startsWith(`${field}:`));
  if (index === -1) return undefined;

  let value = lines[index].slice(field.length + 1).trim();
  if (/^[|>][+-]?(?:\s+#.*)?$/.test(value)) {
    const continuation: string[] = [];
    for (const line of lines.slice(index + 1)) {
      if (line && !/^\s/.test(line)) break;
      continuation.push(line.trim());
    }
    value = continuation.join(" ").trim();
  } else if (value.startsWith('"') && value.endsWith('"')) {
    try {
      value = JSON.parse(value) as string;
    } catch {
      value = value.slice(1, -1);
    }
  } else if (value.startsWith("'") && value.endsWith("'")) {
    value = value.slice(1, -1).replace(/''/g, "'");
  } else {
    value = value.replace(/(?:^|\s+)#.*$/, "");
  }
  return value ? { value, line: index + 1 } : undefined;
}

export function* markdownBodyLines(markdown: string) {
  const { frontmatter, body } = splitFrontmatter(markdown);
  const offset = frontmatter.split("\n").length - 1;
  let fence: string | undefined;
  for (const [index, text] of body.split("\n").entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)\r?$/.exec(text);
    let fenced = Boolean(fence);
    if (marker) {
      if (!fence) {
        fence = marker[1];
        fenced = true;
      } else if (
        marker[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        !marker[2].trim()
      ) {
        fence = undefined;
      }
    }
    yield { text, line: offset + index + 1, fenced };
  }
}

export function isLeadSection(targetHeading: string): boolean {
  return ["__lead__", "lead", "opening"].includes(normalizeHeading(targetHeading));
}

export function parseMarkdownSections(markdown: string): ParsedMarkdownDoc {
  const { frontmatter, body } = splitFrontmatter(markdown);
  const lines = markdown.split("\n");
  const h2Indices: { line: number; heading: string }[] = [];

  for (const { text, line, fenced } of markdownBodyLines(markdown)) {
    if (fenced) continue;
    const match = /^##[ \t]+(.+?)\s*$/.exec(text);
    if (match) h2Indices.push({ line: line - 1, heading: match[1].trim() });
  }

  if (h2Indices.length === 0) {
    return { frontmatter, preamble: body, sections: [] };
  }

  const preamble = lines.slice(frontmatter.split("\n").length - 1, h2Indices[0].line).join("\n");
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

  return { frontmatter, preamble, sections };
}

export function extractSectionContext(
  markdown: string,
  targetHeading: string,
): SectionContext {
  const parsed = parseMarkdownSections(markdown);
  if (isLeadSection(targetHeading)) {
    return {
      targetHeading: "__lead__",
      found: true,
      before: parsed.frontmatter,
      after: parsed.sections.map((section) => section.content).join("\n\n"),
    };
  }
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
    (parsed.frontmatter + parsed.preamble).trimEnd(),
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
  if (isLeadSection(targetHeading)) {
    const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
    const replacement = replacementSection.trim().replace(/\r?\n/g, newline);
    const firstH2 = parsed.sections[0];
    const suffix = firstH2 ? markdown.split("\n").slice(firstH2.startLine).join("\n") : "";
    const prefix = parsed.frontmatter;
    const beforeLead = prefix && replacement
      ? prefix + (prefix.endsWith("\n") ? newline : newline + newline)
      : prefix;
    return beforeLead + (replacement ? replacement + newline + (suffix ? newline : "") : "") + suffix;
  }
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
  const preamble = (parsed.frontmatter + parsed.preamble).trimEnd();
  if (preamble) parts.push(preamble);
  for (let i = 0; i < parsed.sections.length; i++) {
    if (i === idx) {
      parts.push(normalizedReplacement);
    } else {
      parts.push(parsed.sections[i].content.trimEnd());
    }
  }

  return `${parts.join("\n\n")}\n`;
}
