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
const PLAN_PATH = /(?:(?:^|\/)docs\/(?:internal|plans|specs)\/|[.-](?:plan|brief)\.mdx?$)/i;
const ARCHIVE_OR_RESEARCH_PATH = /(?:^|\/)docs\/(?:research|benchmarks|core-tech\/benchmarks)\//i;
const SUPPORT_DOC = /(?:^|\/)(?:AGENTS|PRODUCT|PLANS|EDITORIAL|CURATOR|TASTE|WRITER|REVIEW|LICENSE|CHANGELOG|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY)\.mdx?$/i;
const PUBLIC_DOC = /^(?:README\.mdx?$)|(?:^|\/)(?:docs|documentation|content\/docs|content\/documentation)\//i;
const SUBMIT_GUIDES: LlmToolDefinition = {
  name: "submit_workspace_guides",
  description: "Return the synthesized Markdown guides and optional workspace document discovery and scan rules.",
  parameters: {
    type: "object",
    properties: {
      ...Object.fromEntries(Object.keys(GUIDE_FILES).map((key) => [key, { type: "string" }])),
      documents: {
        type: "array",
        description: "Authored documentation targets discovered in the repository.",
        items: {
          type: "object",
          properties: {
            slug: { type: "string" },
            target: { type: "string" },
            surface: { type: "string" },
            plan: { type: "string" },
          },
          required: ["target"],
        },
      },
      scan: {
        type: "object",
        description: "Optional workspace scan include/exclude globs (such as excluding research or benchmark folders).",
        properties: {
          include: { type: "array", items: { type: "string" } },
          exclude: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
};

interface RawBootstrapResponse extends Partial<Record<Guide, unknown>> {
  documents?: unknown;
  scan?: unknown;
}

interface DiscoveredBootstrapDoc extends DocConfig {
  slug?: string;
}

interface BootstrapScanConfig {
  include?: string[];
  exclude?: string[];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildDirectoryInventory(files: string[]): Array<{ dir: string; count: number; samples: string[] }> {
  const grouped = new Map<string, string[]>();
  for (const file of files) {
    const dir = path.posix.dirname(file);
    const bucket = grouped.get(dir) ?? [];
    bucket.push(path.posix.basename(file));
    grouped.set(dir, bucket);
  }
  return [...grouped.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([dir, names]) => ({
      dir,
      count: names.length,
      samples: names.slice(0, 8),
    }));
}

function matchesNavReference(file: string, navText: string): boolean {
  if (!navText) return false;
  const withoutExt = file.replace(/\.mdx?$/i, "");
  if (navText.includes(file) || navText.includes(withoutExt)) return true;

  const contentSuffix = /(?:^|\/)(?:src\/)?content\/(.+)$/i.exec(withoutExt)?.[1];
  if (
    contentSuffix &&
    (navText.includes(contentSuffix) ||
      navText.includes(`${contentSuffix}.md`) ||
      navText.includes(`${contentSuffix}.mdx`))
  ) {
    return true;
  }

  const docRootSuffix = /(?:^|\/)(?:docs|documentation)\/(.+)$/i.exec(withoutExt)?.[1];
  if (
    docRootSuffix &&
    new RegExp(`(?:['"\`/]|\\$\\{[^}]*\\}\\/)${escapeRegExp(docRootSuffix)}(?:\\.mdx?)?(?:['"\`/#?]|$)`).test(navText)
  ) {
    return true;
  }

  const stem = path.posix.basename(withoutExt);
  if (stem.length >= 3 && !/^(?:index|readme|overview|intro|notes|plan|brief)$/i.test(stem)) {
    const stemPattern = new RegExp(`(?:['"\`/]|\\$\\{[^}]*\\}\\/)${escapeRegExp(stem)}(?:\\.mdx?)?(?:['"\`/#?]|$)`);
    if (stemPattern.test(navText)) return true;
  }

  return false;
}

function normalizeValidMarkdownPath(raw: unknown, validFiles: ReadonlySet<string>): string | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/") || normalized.startsWith("../") || normalized.includes("/../")) {
    return undefined;
  }
  return validFiles.has(normalized) ? normalized : undefined;
}

function parseLlmDocuments(
  rawDocuments: unknown,
  validFiles: ReadonlySet<string>,
  plans: Map<string, string>,
): DiscoveredBootstrapDoc[] | undefined {
  if (!Array.isArray(rawDocuments)) return undefined;
  const validated: Array<{ slug?: string; target: string; surface?: string; plan?: string }> = [];
  const seenTargets = new Set<string>();
  for (const item of rawDocuments) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const target = normalizeValidMarkdownPath(record.target, validFiles);
    if (!target || seenTargets.has(target)) continue;
    seenTargets.add(target);
    const rawPlan = normalizeValidMarkdownPath(record.plan, validFiles);
    const plan = rawPlan && rawPlan !== target ? rawPlan : undefined;
    const surface = typeof record.surface === "string" && record.surface.trim()
      ? record.surface.trim()
      : undefined;
    const rawSlug = typeof record.slug === "string" && record.slug.trim()
      ? slugifyDoc(record.slug.trim())
      : undefined;
    validated.push({
      ...(rawSlug ? { slug: rawSlug } : {}),
      target,
      ...(surface ? { surface } : {}),
      ...(plan ? { plan } : {}),
    });
  }
  if (validated.length === 0) return undefined;
  const allTargets = validated.map((item) => item.target);
  return validated.map((item) => {
    const plan = item.plan ?? bindPlan(item.target, allTargets, plans);
    return {
      ...(item.slug ? { slug: item.slug } : {}),
      target: item.target,
      surface: item.surface ?? inferSurface(item.target),
      ...(plan ? { plan } : {}),
    };
  });
}

function parseScanPatterns(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items = [...new Set(
    raw
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean),
  )];
  return items.length > 0 ? items : undefined;
}

function parseLlmScan(rawScan: unknown): BootstrapScanConfig | undefined {
  if (!rawScan || typeof rawScan !== "object") return undefined;
  const record = rawScan as Record<string, unknown>;
  const include = parseScanPatterns(record.include);
  const exclude = parseScanPatterns(record.exclude);
  if (!include && !exclude) return undefined;
  return {
    ...(include ? { include } : {}),
    ...(exclude ? { exclude } : {}),
  };
}

async function listConfigFiles(repoRoot: string, dir = "", depth = 0): Promise<string[]> {
  const items = await readdir(path.join(repoRoot, dir), { withFileTypes: true });
  const files = items.filter((item) => item.isFile() && CONFIG_NAME.test(item.name))
    .map((item) => path.posix.join(dir, item.name));
  if (depth >= 4) return files;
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
  const validMarkdownSet = new Set(markdownFiles);
  const inventory = buildDirectoryInventory(markdownFiles);
  const plans = new Map(await Promise.all(markdownFiles.filter((file) => PLAN_PATH.test(file)).map(async (file) =>
    [file, await readEvidence(repoRoot, file) ?? ""] as const)));
  const navEvidence = await Promise.all(configFiles.map((file) => readEvidence(repoRoot, file)));
  const navText = navEvidence.filter(Boolean).join("\n");
  const configuredTargets = new Set(Object.values(config.docs).map((doc) => doc.target.replace(/^\.\//, "")));
  const targets = markdownFiles.filter((file) => {
    if (configuredTargets.has(file)) return true;
    if (plans.has(file) || SUPPORT_DOC.test(file) || ARCHIVE_OR_RESEARCH_PATH.test(file)) return false;
    return PUBLIC_DOC.test(file) || matchesNavReference(file, navText);
  });
  const fallbackDiscovered: DiscoveredBootstrapDoc[] = targets.map((target) => {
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
  const needsDiscovery = params.overwrite === true || Object.keys(config.docs).length === 0;

  let guides: Partial<Record<Guide, string>> = {};
  let discovered: DiscoveredBootstrapDoc[] = fallbackDiscovered;
  let llmScan: BootstrapScanConfig | undefined;
  if (requested.length || needsDiscovery) {
    const readme = markdownFiles.find((file) => /^README\.mdx?$/i.test(file));
    const evidenceFiles = [...new Set([
      ...(readme ? [readme] : []), "AGENTS.md", ...configFiles.slice(0, 14),
      ...[...plans.keys()].slice(0, 12), ...targets.slice(0, 24),
    ])];
    const configFileSet = new Set(configFiles);
    const evidence = await Promise.all(evidenceFiles.map(async (file) => ({
      path: file,
      content: (await readEvidence(repoRoot, file))?.slice(0, file === readme || configFileSet.has(file) ? 16_000 : 4_000),
    })));
    const role = resolveRoleConfig(config, "planner");
    const response = await completeWithTerminalTool<RawBootstrapResponse>({
      llm: params.llm,
      tool: SUBMIT_GUIDES,
      request: {
        ...role,
        role: "planner",
        systemPrompt: buildBootstrapWorkspacePrompt({ repoName: path.basename(repoRoot), existingGuides }),
        maxTokens: 16_384,
        messages: [{ role: "user", content: JSON.stringify({
          requested,
          inventory,
          documents: fallbackDiscovered,
          topLevel: (await readdir(repoRoot)).filter((name) => !name.startsWith(".")),
          evidence: evidence.filter(({ content }) => content !== undefined),
        }) }],
      },
    });
    const parsedDocs = parseLlmDocuments(response.documents, validMarkdownSet, plans);
    if (parsedDocs) discovered = parsedDocs;
    llmScan = parseLlmScan(response.scan);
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
      const { slug: preferredSlug, ...docEntry } = discoveredDoc;
      const existing = Object.entries(docs).find(([, doc]) => doc.target.replace(/^\.\//, "") === docEntry.target);
      if (existing) {
        const [key, doc] = existing;
        if (!doc.plan && docEntry.plan) docs[key] = { ...doc, plan: docEntry.plan };
        continue;
      }
      if (Object.values(config.docs).some((doc) => doc.target.replace(/^\.\//, "") === docEntry.target)) continue;
      const base = preferredSlug || slugifyDoc(docEntry.target);
      let key = base;
      for (let n = 2; docs[key] || config.docs[key]; n++) key = `${base}-${n}`;
      docs[key] = docEntry;
    }

    let nextScan = persisted.scan;
    if (llmScan) {
      if (params.overwrite) {
        nextScan = { ...llmScan };
      } else {
        const mergedInclude = persisted.scan?.include?.length ? persisted.scan.include : llmScan.include;
        const mergedExclude = persisted.scan?.exclude?.length ? persisted.scan.exclude : llmScan.exclude;
        if (mergedInclude || mergedExclude) {
          nextScan = {
            ...(mergedInclude ? { include: mergedInclude } : {}),
            ...(mergedExclude ? { exclude: mergedExclude } : {}),
          };
        }
      }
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
    const docsChanged = JSON.stringify(docs) !== JSON.stringify(persisted.docs ?? {});
    const scanChanged = JSON.stringify(nextScan ?? null) !== JSON.stringify(persisted.scan ?? null);
    if (!params.dryRun && (raw === null || docsChanged || scanChanged)) {
      const nextPersisted: Partial<ProserConfig> = {
        ...persisted,
        docs,
        ...(nextScan ? { scan: nextScan } : {}),
      };
      await writeFileAtomic(configPath, `${JSON.stringify(nextPersisted, null, 2)}\n`);
    }
    return {
      docs,
      guides,
      files: outputFiles,
      ...(nextScan ? { scan: nextScan } : {}),
      dryRun: params.dryRun === true,
    };
  };
  return params.dryRun ? merge() : withDocLock(repoRoot, "config.json", merge, 5_000);
}
