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
  headingLine?: string;
  ambiguous?: boolean;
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

function findNestedSection(markdown: string, target: string): { start: number; end: number; heading: string } | undefined {
  const lines = markdown.split("\n");
  const headings = [...markdownBodyLines(markdown)].filter(({ text, fenced }) => !fenced && /^#{1,3}[ \t]+/.test(text));
  const index = headings.findIndex(({ text }) => /^###[ \t]+/.test(text) && normalizeHeading(text) === normalizeHeading(target));
  if (index < 0 || !/^###[ \t]+/.test(headings[index].text)) return undefined;
  const startLine = headings[index].line - 1;
  const endLine = headings[index + 1]?.line ? headings[index + 1].line - 1 : lines.length;
  const start = lines.slice(0, startLine).reduce((n, line) => n + line.length + 1, 0);
  const end = endLine === lines.length ? markdown.length : lines.slice(0, endLine).reduce((n, line) => n + line.length + 1, 0);
  return { start, end, heading: headings[index].text.trimEnd() };
}

export function extractSectionContext(
  markdown: string,
  targetHeading: string,
): SectionContext {
  const level = /^(#{2,3})[ \t]+/.exec(targetHeading.trim())?.[1].length;
  const matches = [...markdownBodyLines(markdown)].filter(({ text, fenced }) =>
    !fenced && /^#{2,3}[ \t]+/.test(text) && normalizeHeading(text) === normalizeHeading(targetHeading) &&
    (!level || text.match(/^#+/)?.[0].length === level));
  if (matches.length > 1) return { targetHeading: stripHeadingPrefix(targetHeading), found: false, ambiguous: true, before: markdown.trimEnd(), after: "" };
  const nested = level !== 2 && matches.length === 1 ? findNestedSection(markdown, targetHeading) : undefined;
  if (nested) return { targetHeading: stripHeadingPrefix(nested.heading), headingLine: nested.heading, found: true, before: markdown.slice(0, nested.start).trimEnd(), after: markdown.slice(nested.end).trimEnd() };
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
  const idx = level === 3 ? -1 : parsed.sections.findIndex((s) => s.normalizedHeading === normTarget);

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
    headingLine: `## ${parsed.sections[idx].heading}`,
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
  const ctx = extractSectionContext(markdown, targetHeading);
  if (ctx.ambiguous) throw new Error(`Section "${targetHeading}" is ambiguous; prefix ## or ### to disambiguate.`);
  const level = /^(#{2,3})[ \t]+/.exec(targetHeading.trim())?.[1].length;
  const nested = level !== 2 && ctx.headingLine?.startsWith("### ") ? findNestedSection(markdown, targetHeading) : undefined;
  if (nested) {
    const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
    const replacement = replacementSection.trim();
    const heading = /^(#{2,3})[ \t]+([^\r\n]*)/.exec(replacement);
    const content = heading && normalizeHeading(heading[0]) === normalizeHeading(nested.heading)
      ? nested.heading + replacement.slice(heading[0].length)
      : `${nested.heading}${newline}${newline}${replacement}`;
    return markdown.slice(0, nested.start) + content + newline + (nested.end < markdown.length ? newline : "") + markdown.slice(nested.end);
  }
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
  const idx = level === 3 ? -1 : parsed.sections.findIndex((s) => s.normalizedHeading === normTarget);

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

export interface SpanContext {
  found: boolean;
  target: string;
  before: string;
  after: string;
  startLine: number;
  endLine: number;
  matchCount: number;
}

function trimOuterBlankLines(text: string): string {
  return text.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/(?:\r?\n[ \t]*)+$/, "");
}

export function extractSpanContext(markdown: string, targetQuote: string): SpanContext {
  const quote = trimOuterBlankLines(targetQuote).replace(/\r\n/g, "\n");
  const offsets: number[] = [];
  let normalized = "";
  for (let i = 0; i < markdown.length; i++) {
    offsets.push(i);
    if (markdown[i] === "\r" && markdown[i + 1] === "\n") i++;
    normalized += markdown[i];
  }
  offsets.push(markdown.length);
  const matches: number[] = [];
  if (quote) {
    let index = normalized.indexOf(quote);
    while (index !== -1) {
      matches.push(index);
      index = normalized.indexOf(quote, index + 1);
    }
  }
  if (matches.length !== 1) return { found: false, target: quote, before: markdown, after: "", startLine: 0, endLine: 0, matchCount: matches.length };
  const start = matches[0];
  const before = markdown.slice(0, offsets[start]);
  const target = markdown.slice(offsets[start], offsets[start + quote.length]);
  const startLine = (before.match(/\n/g)?.length ?? 0) + 1;
  return { found: true, target, before, after: markdown.slice(offsets[start + quote.length]), startLine, endLine: startLine + (target.match(/\n/g)?.length ?? 0), matchCount: 1 };
}

export function spliceSpan(markdown: string, targetQuote: string, replacement: string): string {
  const context = extractSpanContext(markdown, targetQuote);
  if (!context.matchCount) throw new Error("Target span was not found in document.");
  if (!context.found) throw new Error("Target span matched multiple locations; include adjacent lines to make it unique.");
  const newline = context.target.includes("\r\n") || (!context.target.includes("\n") && markdown.includes("\r\n")) ? "\r\n" : "\n";
  return context.before + trimOuterBlankLines(replacement).replace(/\r?\n/g, newline) + context.after;
}

export interface AssembleSectionOp { section: string; from: string; sourceSection?: string }
export interface AssembleSpanOp { targetQuote: string; replacement?: string; from?: string; sourceSection?: string }

function sourceText(sources: Record<string, string>, key: string): string {
  if (!Object.hasOwn(sources, key)) throw new Error(`Source "${key}" was not found.`);
  return sources[key];
}

function sectionText(markdown: string, heading: string): string {
  if (isLeadSection(heading)) return parseMarkdownSections(markdown).preamble.trim();
  const nested = findNestedSection(markdown, heading);
  if (nested) return markdown.slice(nested.start, nested.end).trim();
  const section = parseMarkdownSections(markdown).sections.find((item) => item.normalizedHeading === normalizeHeading(heading));
  if (!section) throw new Error(`Section "${heading}" was not found in source.`);
  return section.content.trim();
}

export function assembleMarkdown(params: { base: string; sources: Record<string, string>; sections?: AssembleSectionOp[]; replacements?: AssembleSpanOp[] }): string {
  let result = sourceText(params.sources, params.base);
  for (const op of params.sections ?? []) {
    let replacement = sectionText(sourceText(params.sources, op.from), op.sourceSection ?? op.section);
    if (op.sourceSection && normalizeHeading(op.sourceSection) !== normalizeHeading(op.section) && !isLeadSection(op.section)) {
      const nested = findNestedSection(result, op.section);
      const destination = nested?.heading ?? `## ${stripHeadingPrefix(op.section)}`;
      replacement = replacement.replace(/^#{2,3}[ \t]+[^\r\n]*/, destination);
    }
    const context = extractSectionContext(result, op.section);
    if (context.ambiguous) throw new Error(`Section "${op.section}" is ambiguous; prefix ## or ### to disambiguate.`);
    if (!context.found) throw new Error(`Section "${op.section}" was not found in document.`);
    result = spliceSection(result, op.section, replacement);
  }
  for (const op of params.replacements ?? []) {
    let replacement = op.replacement;
    if (replacement === undefined) {
      if (!op.from || !op.sourceSection) throw new Error("Span replacement requires replacement text or a source and source section.");
      replacement = sectionText(sourceText(params.sources, op.from), op.sourceSection);
    }
    result = spliceSpan(result, op.targetQuote, replacement);
  }
  return result;
}

export function extractPlanInvariants(planMarkdown: string | null | undefined, options: { strict?: boolean } = {}): string | null {
  if (!planMarkdown?.trim()) return null;
  const parsed = parseMarkdownSections(planMarkdown);
  const structured = parsed.sections.some((section) => ["locked invariants", "active angle"].includes(section.normalizedHeading));
  if (options.strict && !structured) return null;
  const parts = [parsed.frontmatter + parsed.preamble, ...parsed.sections.filter((section) => section.normalizedHeading !== "active angle").map((section) => section.content)];
  return parts.map((part) => part.trim()).filter(Boolean).join("\n\n") || null;
}

export function extractMechanicalAnchors(markdown: string): { leading: string | null; trailing: string | null } {
  const { frontmatter, body } = splitFrontmatter(markdown);
  let length = 0;
  const block = /^(?:[ \t]*\r?\n)*[ \t]*(?:<!--[\s\S]*?-->|<([A-Za-z][\w:-]*)\b[^>]*>[\s\S]*?<\/\1\s*>|<[^>]+\/>)[ \t]*(?:\r?\n|$)/;
  for (;;) {
    const match = block.exec(body.slice(length));
    if (!match) break;
    length += match[0].length;
  }
  const leading = frontmatter + body.slice(0, length);
  const sections = parseMarkdownSections(markdown).sections;
  const legal = /^(?:license(?:\s*(?:and|&)\s*trademarks?)?|trademarks?|copyright(?:\s*(?:and|&)\s*license)?)$/i;
  let index = sections.length;
  while (index > 0 && legal.test(sections[index - 1].normalizedHeading)) index--;
  const trailing = index < sections.length ? markdown.split("\n").slice(sections[index].startLine).join("\n") : null;
  return { leading: leading.trim() ? leading : null, trailing };
}
