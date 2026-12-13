import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { listMarkdownFiles } from "../scanner/static-scanner.js";
import type { DocConfig, LlmClient, LlmToolDefinition, ProserConfig } from "../types.js";
import { getRepoConfigPath, inferSurface, resolveRoleConfig, slugifyDoc } from "../workspace/config.js";
import { readTextIfExists, withDocLock, writeFileAtomic } from "../workspace/fs.js";
import { buildBootstrapWorkspacePrompt } from "./bootstrap-prompts.js";
import { completeWithTerminalTool } from "./structured-output.js";

const GUIDE_FILES = {
  product: "PRODUCT.md",
  plans: "PLANS.md",
  editorial: "EDITORIAL.md",
  taste: "TASTE.md",
} as const;
type Guide = keyof typeof GUIDE_FILES;

const CONFIG_NAME = /^(?:documentation\.[cm]?[jt]s|docusaurus\.config\..+|sidebars\..+|astro\.config\..+|mkdocs\.ya?ml|docs\.json|mint\.json|_config\.ya?ml)$/i;
const PLAN_PATH = /(?:^docs\/(?:internal|plans|specs)\/|[.-](?:plan|brief)\.mdx?$)/i;
const SUPPORT_DOC = /(?:^|\/)(?:AGENTS|PRODUCT|PLANS|EDITORIAL|CURATOR|TASTE|WRITER|REVIEW|LICENSE|CHANGELOG|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY)\.mdx?$/i;
const PUBLIC_DOC = /^(?:README\.mdx?$|(?:docs|documentation|website\/docs|src\/content\/docs|content\/docs)\/)/i;
const SUBMIT_GUIDES: LlmToolDefinition = {
  name: "submit_workspace_guides",
  description: "Return the synthesized Markdown guides.",
  parameters: {
    type: "object",
    properties: Object.fromEntries(Object.keys(GUIDE_FILES).map((key) => [key, { type: "string" }])),
  },
};

async function listConfigFiles(repoRoot: string, dir = "", depth = 0): Promise<string[]> {
  const items = await readdir(path.join(repoRoot, dir), { withFileTypes: true });
  const files = items.filter((item) => item.isFile() && CONFIG_NAME.test(item.name))
    .map((item) => path.posix.join(dir, item.name));
  if (depth >= 3) return files;
  const dirs = items.filter((item) =>
    item.isDirectory() && !/^(?:\.|node_modules$|dist$|build$|vendor$|coverage$)/.test(item.name));
  const nested = await Promise.all(dirs.map((item) => listConfigFiles(repoRoot, path.posix.join(dir, item.name), depth + 1)));
  return [...files, ...nested.flat()].sort();
}

async function readEvidence(repoRoot: string, file: string): Promise<string | null> {
  const absolute = path.join(repoRoot, file);
  const info = await lstat(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return info?.isFile() ? readTextIfExists(absolute) : null;
}

function bindPlan(target: string, targets: string[], plans: Map<string, string>): string | undefined {
  const references = new Map([...plans].flatMap(([file, content]) => {
    const reference = /^\s*(?:target|doc):[ \t]*(.+)$/im.exec(content)?.[1].trim();
    if (!reference) return [];
    const linked = /^\[[^\]]+\]\(([^)]+)\)$/.exec(reference)?.[1];
    const doc = (linked ?? reference).replace(/^["'`]|["'`]$/g, "").trim();
    const candidates = [doc.replace(/^\.\//, ""), path.posix.normalize(path.posix.join(path.posix.dirname(file), doc))];
    return [[file, targets.find((target) => candidates.includes(target)) ?? doc] as const];
  }));
  const named = [...references].filter(([, doc]) => doc === target);
  if (named.length) return named.length === 1 ? named[0][0] : undefined;

  const stem = path.posix.basename(target, path.posix.extname(target)).toLowerCase();
  if (targets.filter((file) => path.posix.basename(file, path.posix.extname(file)).toLowerCase() === stem).length !== 1) {
    return undefined;
  }
  const matches = [...plans.keys()].filter((file) => {
    if (references.has(file)) return false;
    const name = path.posix.basename(file, path.posix.extname(file)).toLowerCase();
    return name.replace(/(?:[.-](?:plan|brief)|^(?:plan|brief)[.-])/g, "") === stem;
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export async function bootstrapWorkspace(params: {
  repoRoot: string;
  config: ProserConfig;
  llm: LlmClient;
  dryRun?: boolean;
  overwrite?: boolean;
}) {
  const { repoRoot, config } = params;
  const proserDir = path.join(repoRoot, ".proser");
  const existingDir = await lstat(proserDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existingDir && !existingDir.isDirectory()) throw new Error(".proser must be a real directory.");
  const [markdownFiles, configFiles] = await Promise.all([
    listMarkdownFiles(repoRoot, { skipDotDirs: true }),
    listConfigFiles(repoRoot),
  ]);
  const plans = new Map(await Promise.all(markdownFiles.filter((file) => PLAN_PATH.test(file)).map(async (file) =>
    [file, await readEvidence(repoRoot, file) ?? ""] as const)));
  const navEvidence = await Promise.all(configFiles.map((file) => readEvidence(repoRoot, file)));
  const navText = navEvidence.filter(Boolean).join("\n");
  const targets = markdownFiles.filter((file) => !plans.has(file) && !SUPPORT_DOC.test(file) && (
    PUBLIC_DOC.test(file) || navText.includes(file) ||
    Object.values(config.docs).some((doc) => doc.target.replace(/^\.\//, "") === file)
  ));
  const discovered = targets.map((target): DocConfig => {
    const plan = bindPlan(target, targets, plans);
    return { target, surface: inferSurface(target), ...(plan ? { plan } : {}) };
  });

  const guideKeys = Object.keys(GUIDE_FILES) as Guide[];
  const existingGuides: Partial<Record<Guide, string>> = {};
  for (const key of guideKeys) {
    const existing = await readEvidence(repoRoot, `.proser/${GUIDE_FILES[key]}`);
    if (existing !== null) existingGuides[key] = existing;
  }
  if (existingGuides.editorial === undefined) {
    const legacy = await readEvidence(repoRoot, ".proser/CURATOR.md");
    if (legacy !== null) existingGuides.editorial = legacy;
  }
  const requested = guideKeys.filter((key) =>
    (key !== "plans" || plans.size > 0) && (params.overwrite || existingGuides[key] === undefined));

  let guides: Partial<Record<Guide, string>> = {};
  if (requested.length) {
    const readme = markdownFiles.find((file) => /^README\.mdx?$/i.test(file));
    const evidenceFiles = [...new Set([
      ...(readme ? [readme] : []), "AGENTS.md", ...configFiles.slice(0, 14),
      ...[...plans.keys()].slice(0, 12), ...targets.slice(0, 24),
    ])];
    const evidence = await Promise.all(evidenceFiles.map(async (file) => ({
      path: file,
      content: (await readEvidence(repoRoot, file))?.slice(0, file === readme ? 16_000 : 4_000),
    })));
    const role = resolveRoleConfig(config, "planner");
    const response = await completeWithTerminalTool<Partial<Record<Guide, unknown>>>({
      llm: params.llm,
      tool: SUBMIT_GUIDES,
      request: {
        ...role,
        role: "planner",
        systemPrompt: buildBootstrapWorkspacePrompt({ repoName: path.basename(repoRoot), existingGuides }),
        maxTokens: 16_384,
        messages: [{ role: "user", content: JSON.stringify({
          requested,
          documents: discovered,
          topLevel: (await readdir(repoRoot)).filter((name) => !name.startsWith(".")),
          evidence: evidence.filter(({ content }) => content !== undefined),
        }) }],
      },
    });
    guides = Object.fromEntries(requested.map((key) => {
      const text = response[key];
      if (typeof text !== "string" || !text.trim() || text.includes("\u2014")) {
        throw new Error(`Bootstrap did not return usable ${GUIDE_FILES[key]} content.`);
      }
      return [key, text.trim()];
    }));
  }

  const merge = async () => {
    const configPath = getRepoConfigPath(repoRoot);
    const raw = await readEvidence(repoRoot, ".proser/config.json");
    if (raw === null && await lstat(configPath).catch(() => null)) throw new Error("Workspace config must be a regular file.");
    const persisted = raw === null ? {} : JSON.parse(raw) as Partial<ProserConfig>;
    const docs = { ...(persisted.docs ?? {}) };
    for (const discoveredDoc of discovered) {
      const existing = Object.entries(docs).find(([, doc]) => doc.target.replace(/^\.\//, "") === discoveredDoc.target);
      if (existing) {
        const [key, doc] = existing;
        if (!doc.plan && discoveredDoc.plan) docs[key] = { ...doc, plan: discoveredDoc.plan };
        continue;
      }
      if (Object.values(config.docs).some((doc) => doc.target === discoveredDoc.target)) continue;
      const base = slugifyDoc(discoveredDoc.target);
      let key = base;
      for (let n = 2; docs[key] || config.docs[key]; n++) key = `${base}-${n}`;
      docs[key] = discoveredDoc;
    }
    const outputFiles: string[] = [];
    for (const key of requested) {
      const file = `.proser/${GUIDE_FILES[key]}`;
      if (Object.values(docs).some((doc) => path.resolve(repoRoot, doc.target) === path.join(repoRoot, file))) continue;
      if (key === "editorial" && !params.overwrite && await readEvidence(repoRoot, ".proser/CURATOR.md") !== null) continue;
      const info = await lstat(path.join(repoRoot, file)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (info && (!params.overwrite || !info.isFile())) continue;
      outputFiles.push(file);
      if (!params.dryRun) await writeFileAtomic(path.join(repoRoot, file), `${guides[key]}\n`);
    }
    if (!params.dryRun && (raw === null || JSON.stringify(docs) !== JSON.stringify(persisted.docs ?? {}))) {
      await writeFileAtomic(configPath, `${JSON.stringify({ ...persisted, docs }, null, 2)}\n`);
    }
    return { docs, guides, files: outputFiles, dryRun: params.dryRun === true };
  };
  return params.dryRun ? merge() : withDocLock(repoRoot, "config.json", merge, 5_000);
}
