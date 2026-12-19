export function splitFrontmatter(markdown: string): { frontmatter: string; body: string } {
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?^---[ \t]*(?:\r?\n|$)/m.exec(markdown);
  const prefix = frontmatter?.index === 0 ? frontmatter[0] : "";
  return { frontmatter: prefix, body: markdown.slice(prefix.length) };
}

export interface MarkdownBlock {
  id: string;
  start: number;
  end: number;
  kind: "section" | "heading" | "list" | "item" | "block" | "frontmatter";
  children: MarkdownBlock[];
}

export interface MarkdownBlockTree {
  markdown: string;
  nodes: Map<string, MarkdownBlock>;
  roots: MarkdownBlock[];
}

export function parseMarkdownBlocks(markdown: string): MarkdownBlockTree {
  const nodes = new Map<string, MarkdownBlock>();
  const roots: MarkdownBlock[] = [];
  const lines = [...markdown.matchAll(/[^\n]+\n?|\n/g)].map(match => ({
    text: match[0].replace(/\r?\n$/, ""),
    start: match.index!,
    end: match.index! + match[0].replace(/\r?\n$/, "").length,
  }));
  const add = (id: string, start: number, end: number, kind: MarkdownBlock["kind"], parent?: MarkdownBlock) => {
    const node: MarkdownBlock = { id, start, end, kind, children: [] };
    nodes.set(id, node);
    (parent?.children ?? roots).push(node);
    return node;
  };
  const heading = (line: string) => /^ {0,3}(#{1,6})[ \t]+/.exec(line);
  const list = (line: string) => /^( {0,3})(?:[-+*]|\d+[.)])[ \t]+/.exec(line);
  const fence = (line: string) => /^ {0,3}(`{3,}|~{3,})/.exec(line);
  const html = (line: string) => /^\s*(?:<!--|<[a-zA-Z][\w:-]*(?:\s|>|\/))/.test(line);
  const thematic = (line: string) => /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
  const pipe = (line: string) => /^\s*\|/.test(line);
  const tableDelimiter = (line: string) => /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/.test(line);
  const quote = (line: string) => /^ {0,3}>/.test(line);
  const special = (line: string) => heading(line) || fence(line) || html(line) || thematic(line) || list(line) || pipe(line) || quote(line);
  let i = 0;
  const frontmatter = splitFrontmatter(markdown).frontmatter;
  while (i < lines.length && lines[i].start < frontmatter.length) i++;
  let prefixEnd = i ? lines[i - 1].end : 0;
  const skipBlank = () => { while (i < lines.length && !lines[i].text.trim()) i++; };
  const consumeHtml = () => {
    const first = lines[i++].text;
    if (first.includes("<!--")) {
      if (!first.includes("-->")) while (i < lines.length && !lines[i++].text.includes("-->")) {}
    } else {
      const tag = /^\s*<([\w:-]+)/.exec(first)?.[1];
      if (tag && !first.includes(`</${tag}>`) && !/\/>|^\s*<(?:img|br|hr|input)\b/i.test(first)) {
        const closingTag = new RegExp(`</${tag}\\s*>`, "i");
        const closingLine = lines.findIndex((line, index) => index >= i && closingTag.test(line.text));
        if (closingLine >= 0) i = closingLine + 1;
        else while (i < lines.length && lines[i].text.trim()) i++;
      }
    }
  };
  skipBlank();
  while (i < lines.length && (html(lines[i].text) || /^\s*(?:\[)?!\[/.test(lines[i].text))) {
    if (html(lines[i].text)) consumeHtml(); else i++;
    prefixEnd = lines[i - 1].end;
    skipBlank();
  }
  if (prefixEnd) add("0", 0, prefixEnd, "frontmatter");
  const stack: { node: MarkdownBlock; level: number }[] = [];
  let sectionCount = 0;
  const childId = (parent: MarkdownBlock) => `${parent.id}.${parent.children.filter(node => node.kind !== "heading").length + 1}`;
  const extend = (end: number) => { for (const { node } of stack) node.end = end; };
  while (i < lines.length) {
    skipBlank();
    if (i === lines.length) break;
    const first = lines[i];
    const h = heading(first.text);
    if (h) {
      const level = h[1].length;
      while (stack.length && (level <= 2 || stack[stack.length - 1].level >= level)) stack.pop();
      const parent = stack.at(-1)?.node;
      const node = add(parent ? childId(parent) : String(++sectionCount), first.start, first.end, "section", parent);
      stack.push({ node, level: Math.max(2, level) });
      add(node.id + ".0", first.start, first.end, "heading", node);
      extend(first.end);
      i++;
      continue;
    }
    if (!stack.length) stack.push({ node: add(String(++sectionCount), first.start, first.end, "section"), level: 2 });
    const parent = stack.at(-1)!.node;
    const id = childId(parent);
    const f = fence(first.text);
    const l = list(first.text);
    if (f) {
      i++;
      while (i < lines.length) {
        const closing = fence(lines[i++].text);
        if (closing && closing[1][0] === f[1][0] && closing[1].length >= f[1].length && new RegExp(`^ {0,3}${f[1][0]}{${f[1].length},}\\s*$`).test(lines[i - 1].text)) break;
      }
    } else if (html(first.text)) consumeHtml();
    else if (thematic(first.text)) i++;
    else if (l) {
      const node = add(id, first.start, first.end, "list", parent);
      const indent = l[1].length;
      while (i < lines.length && list(lines[i].text)?.[1].length === indent) {
        const start = lines[i++].start;
        while (i < lines.length) {
          const next = lines[i].text;
          const nextItem = list(next);
          if (nextItem && nextItem[1].length <= indent) break;
          if (!next.trim()) {
            let j = i;
            while (j < lines.length && !lines[j].text.trim()) j++;
            if (j < lines.length && (/^\s+\S/.test(lines[j].text) || list(lines[j].text)?.[1].length === indent)) { i = j; continue; }
            break;
          }
          if (!/^\s/.test(next) && special(next)) break;
          i++;
        }
        let last = i - 1;
        while (!lines[last].text.trim()) last--;
        add(childId(node), start, lines[last].end, "item", node);
        node.end = lines[last].end;
      }
      extend(node.end);
      continue;
    } else {
      const table = pipe(first.text) || (first.text.includes("|") && tableDelimiter(lines[i + 1]?.text ?? ""));
      i++;
      while (i < lines.length && lines[i].text.trim() && (table ? lines[i].text.includes("|") : quote(first.text) ? (quote(lines[i].text) || !special(lines[i].text)) : !special(lines[i].text))) i++;
    }
    const end = lines[i - 1].end;
    add(id, first.start, end, "block", parent);
    extend(end);
  }
  return { markdown, nodes, roots };
}

export function resolveBlockSpan(tree: MarkdownBlockTree, spec: string) {
  const ids = spec.split("..");
  if (ids.length > 2) throw new Error(`Invalid block range "${spec}".`);
  const first = tree.nodes.get(ids[0]);
  const endId = ids.at(-1)!;
  const siblingId = ids.length === 2 && ids[0].includes(".") && !endId.includes(".")
    ? ids[0].slice(0, ids[0].lastIndexOf(".") + 1) + endId : endId;
  const last = tree.nodes.get(siblingId);
  if (!first || !last) throw new Error(`Block "${spec}" was not found. Use numbered Markdown to find valid IDs.`);
  const parentPrefix = (id: string) => id.includes(".") ? id.slice(0, id.lastIndexOf(".")) : "";
  if (ids.length === 2 && parentPrefix(first.id) !== parentPrefix(last.id)) throw new Error(`Block range "${spec}" crosses different parent blocks. Choose sibling endpoints.`);
  const start = Math.min(first.start, last.start);
  const end = Math.max(first.end, last.end);
  return { start, end, before: tree.markdown.slice(0, start), target: tree.markdown.slice(start, end), after: tree.markdown.slice(end) };
}

export function extractBlockContext(markdown: string, block: string) {
  return resolveBlockSpan(parseMarkdownBlocks(markdown), block);
}

export function spliceBlock(markdown: string, block: string, replacement: string): string {
  const { before, after } = extractBlockContext(markdown, block);
  return before + replacement.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, "").replace(/\r?\n/g, markdown.includes("\r\n") ? "\r\n" : "\n") + after;
}

export function formatNumberedMarkdown(markdown: string): string {
  const leaves = [...parseMarkdownBlocks(markdown).nodes.values()].filter(node => !node.children.length);
  let result = markdown;
  for (const node of leaves.reverse()) result = result.slice(0, node.start) + `[${node.id}] ` + result.slice(node.start);
  return result;
}

export function formatNumberedExcerpt(after: string, before: string): string {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = after.length, oldEnd = before.length;
  while (end > start && oldEnd > start && after[end - 1] === before[oldEnd - 1]) { end--; oldEnd--; }
  const leaves = [...parseMarkdownBlocks(after).nodes.values()].filter(node => !node.children.length);
  const selected = leaves.filter(node => node.end > start && node.start < end || (start === end && node.start <= start && node.end >= start));
  return selected.map(node => `[${node.id}] ${after.slice(node.start, node.end)}`).join("\n\n");
}

export type BlockPick = string | { from?: string; block?: string; text?: string };
export interface BlockOperation {
  op: "replace" | "delete" | "insert_before" | "insert_after" | "move";
  target: string;
  with?: string;
  with_text?: string;
  before?: string;
  after?: string;
}

export function assembleBlockTree(params: { sources: Record<string, string>; pick?: BlockPick[]; base?: string; ops?: BlockOperation[]; include_frontmatter?: boolean }): string {
  const trees = new Map<string, MarkdownBlockTree>();
  const source = (key: string) => {
    if (!Object.hasOwn(params.sources, key)) {
      const alias = /^candidate-(\d+)$/.exec(key)?.[1] ?? (/^\d+$/.test(key) ? `candidate-${key}` : key);
      if (Object.hasOwn(params.sources, alias)) key = alias;
    }
    if (!Object.hasOwn(params.sources, key)) throw new Error(`Source "${key}" was not found.`);
    if (!trees.has(key)) trees.set(key, parseMarkdownBlocks(params.sources[key]));
    return trees.get(key)!;
  };
  type Part = { text: string; item: boolean; tree?: MarkdownBlockTree; start?: number; end?: number };
  const part = (tree: MarkdownBlockTree, node: MarkdownBlock): Part => ({ tree, start: node.start, end: node.end, text: tree.markdown.slice(node.start, node.end), item: node.kind === "item" });
  const leaves = (tree: MarkdownBlockTree) => [...tree.nodes.values()].filter(node => !node.children.length);
  const parts = (tree: MarkdownBlockTree, spec: string) => {
    const { start, end } = resolveBlockSpan(tree, spec);
    return leaves(tree).filter(node => node.start >= start && node.end <= end).map(node => part(tree, node));
  };
  const inline = (text: string): Part => {
    const nodes = leaves(parseMarkdownBlocks(text));
    return { text, item: nodes.length === 1 && nodes[0].kind === "item" };
  };
  const ref = (value: string) => {
    const match = /^([^:]+):(.+)$/.exec(value);
    if (!match) throw new Error(`Invalid source reference "${value}". Use source:block.`);
    return parts(source(match[1]), match[2]);
  };
  let output: Part[] = [];
  let style: MarkdownBlockTree;
  if (params.pick?.length) {
    const first = params.pick.find(p => typeof p === "string" || p.from);
    const firstSource = typeof first === "string" ? first.split(":")[0] : first?.from;
    style = source(Object.hasOwn(params.sources, "current") ? "current" : firstSource ?? "current");
    const explicit = params.pick.some(p => {
      const block = typeof p === "string" ? p.split(":")[1] : p.block;
      return block?.split("..").includes("0");
    });
    if (params.include_frontmatter !== false && !explicit && style.nodes.has("0")) output.push(...parts(style, "0"));
    for (const pick of params.pick) {
      if (typeof pick === "string") output.push(...ref(pick));
      else if (pick.text !== undefined) output.push(inline(pick.text));
      else output.push(...parts(source(pick.from ?? "current"), pick.block ?? ""));
    }
  } else {
    if (!params.ops?.length) throw new Error("Provide a non-empty pick sequence or base with ops.");
    style = source(params.base ?? "current");
    const original = leaves(style);
    const resolve = (id: string) => {
      const span = resolveBlockSpan(style, id);
      const start = original.findIndex(node => node.start >= span.start);
      const end = original.findLastIndex(node => node.end <= span.end) + 1;
      return { start, end };
    };
    const removed = new Set<number>();
    const mutations: { start: number; end: number }[] = [];
    const insertions = new Map<number, Part[]>();
    const replacements = new Map<number, Part[]>();
    const anchors: { start: number; end: number }[] = [];
    const insert = (index: number, content: Part[]) => insertions.set(index, [...(insertions.get(index) ?? []), ...content]);
    for (const op of params.ops) {
      if (!["replace", "delete", "insert_before", "insert_after", "move"].includes(op.op)) throw new Error(`Unknown operation "${op.op}".`);
      const target = resolve(op.target);
      const content = op.with !== undefined ? ref(op.with) : op.with_text !== undefined ? [inline(op.with_text)] : [];
      if (["replace", "delete", "move"].includes(op.op)) {
        mutations.push(target);
        for (let index = target.start; index < target.end; index++) {
          if (removed.has(index)) throw new Error(`Overlapping mutation at block "${op.target}".`);
          removed.add(index);
        }
      }
      if (op.op === "move") {
        if (Boolean(op.before) === Boolean(op.after)) throw new Error("Move requires exactly one before or after block.");
        const anchor = resolve((op.before ?? op.after)!);
        if (anchor.start < target.end && target.start < anchor.end) throw new Error("Overlapping move target and destination.");
        const index = op.before ? anchor.start : anchor.end;
        anchors.push(anchor);
        insert(index, original.slice(target.start, target.end).map(node => part(style, node)));
      } else if (op.op !== "delete") {
        if (!content.length) throw new Error(`${op.op} requires with or with_text.`);
        const index = op.op === "insert_after" ? target.end : target.start;
        if (op.op === "replace") replacements.set(index, content);
        else {
          anchors.push(target);
          insert(index, content);
        }
      }
    }
    for (const anchor of anchors) {
      for (const mutation of mutations) {
        const overlap = anchor.start < mutation.end && mutation.start < anchor.end;
        const same = anchor.start === mutation.start && anchor.end === mutation.end;
        if (overlap && !same) throw new Error("Overlapping insertion and mutation.");
      }
    }
    for (let i = 0; i <= original.length; i++) {
      output.push(...(insertions.get(i) ?? []), ...(replacements.get(i) ?? []));
      if (i < original.length && !removed.has(i) && (params.include_frontmatter !== false || original[i].id !== "0")) output.push(part(style, original[i]));
    }
  }
  const newline = style.markdown.includes("\r\n") ? "\r\n" : "\n";
  return output.map((p, i) => {
    const prev = output[i - 1];
    let separator = "";
    if (prev) {
      const between = prev.tree && prev.tree === p.tree && prev.end! <= p.start!
        ? prev.tree.markdown.slice(prev.end, p.start) : undefined;
      separator = between !== undefined && /^[\r\n \t]*$/.test(between)
        ? between : p.item && prev.item ? newline : newline + newline;
    }
    return separator + p.text.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, "").replace(/\r?\n/g, newline);
  }).join("") + (output.length ? newline : "");
}
