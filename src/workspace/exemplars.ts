import { lstat } from "node:fs/promises";
import { diffLines } from "diff";
import path from "node:path";
import { markdownBodyLines } from "../markdown/sections.js";
import { getGlobalProserDirs } from "./config.js";
import { ensureProserStateDir, readTextIfExists, sha256, withFileLock, writeFileAtomic } from "./fs.js";

const safeName = /^[a-z0-9][a-z0-9_.-]*$/i;
const sources = ["human_edit", "accepted_compare", "accepted_rewrite"] as const;

export interface Exemplar {
  id: string;
  title: string;
  surface: string;
  source: typeof sources[number];
  doc?: string;
  tags?: string[];
  before: string;
  after: string;
  note?: string;
}

function valid(entry: Exemplar): boolean {
  return typeof entry.id === "string" && safeName.test(entry.id) &&
    typeof entry.surface === "string" && safeName.test(entry.surface) &&
    typeof entry.title === "string" && !!entry.title.trim() && !/[\r\n]/.test(entry.title) &&
    sources.includes(entry.source) &&
    [entry.before, entry.after].every(text => typeof text === "string" && !!text.trim() && text.length <= 1500) &&
    (entry.note === undefined || typeof entry.note === "string") &&
    [entry.before, entry.after, entry.note ?? ""].every(text => !/^#{2,3} /m.test(text)) &&
    (entry.doc === undefined || /^[^\r\n<>]+$/.test(entry.doc)) &&
    (entry.tags === undefined || Array.isArray(entry.tags) && entry.tags.every(tag => typeof tag === "string" && safeName.test(tag)));
}

export function formatExemplar(entry: Exemplar): string {
  return [
    "## " + entry.title,
    "<!-- proser:exemplar id=" + entry.id + " source=" + entry.source +
      (entry.doc ? " doc=" + (/\s/.test(entry.doc) ? encodeURIComponent(entry.doc) : entry.doc) : "") +
      (entry.tags?.length ? " tags=" + entry.tags.join(",") : "") + " -->",
    "", "### Before", entry.before, "", "### After", entry.after,
    ...(entry.note === undefined ? [] : ["", "### Note", entry.note]),
  ].join("\n");
}

function parse(markdown: string, surface: string): Exemplar[] {
  const entries: Exemplar[] = [];
  const pattern = /^## ([^\r\n]+)\r?\n<!-- proser:exemplar ([^\r\n]+?) -->\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/gm;
  for (const [, title, metadata, body] of markdown.matchAll(pattern)) {
    const attributes = Object.fromEntries([...metadata.matchAll(/(\w+)=([^\s]+)/g)].map(([, key, value]) => [key, value]));
    const sections = /^\s*### Before\r?\n([\s\S]*?)\r?\n### After\r?\n([\s\S]*?)(?:\r?\n### Note\r?\n([\s\S]*))?$/.exec(body);
    if (!sections || !attributes.id || !attributes.source) continue;
    const entry: Exemplar = {
      id: attributes.id, title, surface, source: attributes.source as Exemplar["source"],
      doc: attributes.doc, tags: attributes.tags?.split(","),
      before: sections[1].replace(/\r?\n$/, ""), after: sections[2].replace(/\r?\n+$/, ""),
      note: sections[3]?.replace(/\r?\n+$/, ""),
    };
    if (valid(entry)) entries.push(entry);
  }
  return entries;
}

async function checkExemplarPath(baseDir: string, ...components: string[]) {
  let current = path.resolve(baseDir);
  for (const [index, component] of components.entries()) {
    current = path.join(current, component);
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) return;
    if (info.isSymbolicLink()) throw new Error("Symbolic links are forbidden in exemplar paths: " + current);
    if (index === components.length - 1 ? !info.isFile() : !info.isDirectory()) {
      throw new Error("Invalid exemplar path: " + current);
    }
  }
}

async function readExemplarFile(baseDir: string, ...components: string[]) {
  await checkExemplarPath(baseDir, ...components);
  return readTextIfExists(path.join(baseDir, ...components));
}

export async function retrieveExemplars(repoRoot: string, surface: string, context: string, max = 3): Promise<string> {
  const limit = Math.min(5, Math.max(0, Math.trunc(max)));
  if (!limit || !safeName.test(surface)) return "";
  const tokens = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
  const query = tokens(context);
  const entries = new Map<string, { entry: Exemplar; local: boolean; order: number; score: number }>();
  const roots = [...getGlobalProserDirs(), path.join(repoRoot, ".proser")];
  for (const [index, directory] of roots.entries()) {
    const root = path.resolve(directory);
    for (const name of new Set(["general", surface])) {
      const markdown = await readExemplarFile(path.dirname(root), path.basename(root), "exemplars", name + ".md");
      for (const [order, entry] of parse(markdown ?? "", name).entries()) {
        const score = [...tokens([entry.before, entry.note, ...entry.tags ?? []].join(" "))]
          .filter(token => query.has(token)).length;
        entries.set(JSON.stringify([name, entry.id]), { entry, local: index === roots.length - 1, order, score });
      }
    }
  }
  const activeIds = new Set([...entries.values()].filter(({ entry }) => entry.surface === surface).map(({ entry }) => entry.id));
  return [...entries.values()].filter(({ entry }) => entry.surface === surface || !activeIds.has(entry.id)).sort((a, b) => Number(b.entry.surface === surface) - Number(a.entry.surface === surface) ||
    b.score - a.score || Number(b.local) - Number(a.local) || b.order - a.order)
    .slice(0, limit).map(({ entry }) => formatExemplar(entry)).join("\n\n");
}

const pendingDirectory = [".proser", "state"];
const pendingFile = "pending-exemplars.json";

export async function readPendingExemplars(repoRoot: string): Promise<Exemplar[]> {
  const stored: unknown = JSON.parse(await readExemplarFile(repoRoot, ...pendingDirectory, pendingFile) ?? "[]");
  return Array.isArray(stored) ? stored.filter(entry => entry && valid(entry)) : [];
}

export function extractExemplarPairs(before: string, after: string, surface: string, doc: string, source: Exemplar["source"]): Exemplar[] {
  const prose = (markdown: string) => [...markdownBodyLines(markdown)].map(({ text, fenced }) =>
    fenced || /^(?: {4}|\t)|^\s*(?:#{1,6}\s|<!--|<\/?\w)/.test(text) ? "" : text).join("\n");
  const pairs: Exemplar[] = [];
  let removed = "";
  let added = "";
  const flush = () => {
    const before = removed.trim();
    const after = added.trim();
    removed = added = "";
    if (before.replace(/\s+/g, " ") === after.replace(/\s+/g, " ")) return;
    const id = sha256(JSON.stringify([source, doc, surface, before, after])).slice(0, 16);
    const entry = { id, title: "Revision in " + doc, source, doc, surface, before, after };
    if (valid(entry)) pairs.push(entry);
  };
  for (const change of diffLines(prose(before), prose(after))) {
    if (change.removed) removed += change.value;
    else if (change.added) added += change.value;
    else flush();
  }
  flush();
  return pairs;
}

export async function queueExemplars(repoRoot: string, pairs: Exemplar[]) {
  if (!pairs.length) return;
  const file = path.join(repoRoot, ...pendingDirectory, pendingFile);
  await checkExemplarPath(repoRoot, ...pendingDirectory, pendingFile);
  await checkExemplarPath(repoRoot, ...pendingDirectory, pendingFile + ".lock");
  await ensureProserStateDir(repoRoot);
  await withFileLock(file + ".lock", "pending exemplars", async () => {
    const previous = await readPendingExemplars(repoRoot);
    const merged = new Map([...previous, ...pairs].map(entry => [entry.id, entry]));
    await writeFileAtomic(file, JSON.stringify([...merged.values()], null, 2) + "\n");
  }, 10_000);
}

export async function captureExemplar(repoRoot: string, entry: Exemplar, scope: "repo" | "global" = "repo") {
  if (!valid(entry)) throw new Error("Exemplars require a valid surface, ID, human source, and Before and After passages of 1 to 1,500 characters.");
  const root = path.resolve(scope === "global" ? getGlobalProserDirs().at(-1)! : path.join(repoRoot, ".proser"));
  const baseDir = path.dirname(root);
  const library = [path.basename(root), "exemplars"];
  const name = entry.surface + ".md";
  const file = path.join(baseDir, ...library, name);
  const pending = path.join(repoRoot, ...pendingDirectory, pendingFile);
  await checkExemplarPath(repoRoot, ...pendingDirectory, pendingFile);
  await checkExemplarPath(repoRoot, ...pendingDirectory, pendingFile + ".lock");
  await checkExemplarPath(baseDir, ...library, name);
  await checkExemplarPath(baseDir, ...library, name + ".lock");
  await withFileLock(file + ".lock", entry.surface, async () => {
    const previous = await readExemplarFile(baseDir, ...library, name) ?? "";
    const duplicate = parse(previous, entry.surface).find(candidate => candidate.id === entry.id);
    if (duplicate) {
      if (formatExemplar(duplicate) !== formatExemplar(entry)) throw new Error("An exemplar with this ID already exists.");
    } else {
      await writeFileAtomic(file, (previous ? previous + (previous.endsWith("\n") ? "\n" : "\n\n") : "") + formatExemplar(entry) + "\n");
    }
  }, 10_000);
  await checkExemplarPath(repoRoot, ...pendingDirectory, pendingFile);
  await checkExemplarPath(repoRoot, ...pendingDirectory, pendingFile + ".lock");
  await ensureProserStateDir(repoRoot);
  await withFileLock(pending + ".lock", "pending exemplars", async () => {
    const previous = await readPendingExemplars(repoRoot);
    const remaining = previous.filter(candidate => candidate.id !== entry.id &&
      !(candidate.surface === entry.surface && candidate.source === entry.source &&
        candidate.before === entry.before && candidate.after === entry.after));
    if (remaining.length !== previous.length) await writeFileAtomic(pending, JSON.stringify(remaining, null, 2) + "\n");
  }, 10_000);
  return file;
}
