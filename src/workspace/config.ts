import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { StaticScanOptions } from "../scanner/static-scanner.js";
import type {
  DocConfig,
  DocSurface,
  GuidePathConfig,
  ModelOverrideOptions,
  ProserConfig,
  ProserLintConfig,
  ReasoningEffort,
  ResearchMode,
  ResolvedRoleModelConfig,
  RoleName,
} from "../types.js";
import { ensureProserStateDir, readTextIfExists, sha256, withDocLock, writeFileAtomic } from "./fs.js";

export const DEFAULT_ROLE_REASONING: Record<RoleName, ReasoningEffort> = {
  lintScanner: "low",
  lintModerator: "medium",
  researcher: "medium",
  planner: "medium",
  writer: "low",
  verifier: "medium",
  coldReader: "low",
  critic: "medium",
  tasteObserver: "low",
};

export class MissingModelConfigError extends Error {
  readonly role: RoleName;
  readonly missing: ("provider" | "model")[];

  constructor(role: RoleName, missing: ("provider" | "model")[]) {
    super(
      `Missing ${missing.join(" and ")} for role "${role}". Configure defaults or roles.${role} in .proser/config.json or ~/.proser/config.json, or pass --provider and --model. Proser also loads config from $XDG_CONFIG_HOME/proser (default ~/.config/proser).`,
    );
    this.name = "MissingModelConfigError";
    this.role = role;
    this.missing = missing;
  }
}

export function createDefaultConfig(): ProserConfig {
  return {
    defaults: {},
    roles: {
      lintScanner: {},
      lintModerator: {},
      researcher: { reasoning: "medium" },
      planner: { reasoning: "medium" },
      writer: {},
      verifier: { reasoning: "medium" },
      coldReader: { reasoning: "low" },
      critic: {},
      tasteObserver: { reasoning: "low" },
    },
    docs: {},
  };
}

export function slugifyDoc(targetPath: string): string {
  const normalized = targetPath
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\.md$/i, "");
  return (
    normalized
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "doc"
  );
}

export function inferSurface(targetPath: string): DocSurface {
  const lower = targetPath.toLowerCase();
  if (path.basename(lower) === "readme.md") return "readme";
  if (lower.includes("quickstart") || lower.includes("getting-started")) return "quickstart";
  if (lower.includes("tutorial")) return "tutorial";
  if (lower.includes("release") || lower.includes("changelog")) return "release";
  if (lower.includes("landing") || lower.includes("index.md")) return "landing";
  return "guide";
}

export function getProserDir(repoRoot: string): string {
  return path.join(repoRoot, ".proser");
}

export function getRepoConfigPath(repoRoot: string): string {
  return path.join(getProserDir(repoRoot), "config.json");
}

export function getXdgGlobalProserDir(): string {
  return path.join(process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config"), "proser");
}

export function getHomeGlobalProserDir(): string {
  return path.join(os.homedir(), ".proser");
}

export function getGlobalProserDirs(): string[] {
  return [...new Set([getXdgGlobalProserDir(), getHomeGlobalProserDir()])];
}

export function getWritableGlobalProserDir(): string {
  const home = getHomeGlobalProserDir();
  const xdg = getXdgGlobalProserDir();
  return !existsSync(home) && existsSync(xdg) ? xdg : home;
}

export function getGlobalConfigPath(): string {
  return path.join(getWritableGlobalProserDir(), "config.json");
}

function guideDirs(repoRoot: string, globalDir?: string): string[] {
  return [...(globalDir === undefined ? getGlobalProserDirs() : [globalDir]), getProserDir(repoRoot), repoRoot];
}

function mergeConfigs(base: ProserConfig, override: Partial<ProserConfig>): ProserConfig {
  const roles = { ...base.roles };
  if (override.roles) {
    for (const role of Object.keys(override.roles) as RoleName[]) {
      roles[role] = {
        ...roles[role],
        ...override.roles[role],
      };
    }
  }
  const mergedGuides =
    base.guides || override.guides
      ? {
          ...(base.guides ?? {}),
          ...(override.guides ?? {}),
          ...(base.guides?.surfaces || override.guides?.surfaces
            ? {
                surfaces: {
                  ...(base.guides?.surfaces ?? {}),
                  ...(override.guides?.surfaces ?? {}),
                },
              }
            : {}),
        }
      : undefined;

  const mergedLint =
    base.lint || override.lint
      ? {
          ...(base.lint ?? {}),
          ...(override.lint ?? {}),
        }
      : undefined;

  const mergedScan =
    base.scan || override.scan
      ? {
          ...(base.scan ?? {}),
          ...(override.scan ?? {}),
        }
      : undefined;

  const mergedReview =
    base.review || override.review
      ? {
          ...(base.review ?? {}),
          ...(override.review ?? {}),
        }
      : undefined;

  const mergedWriter =
    base.writer || override.writer
      ? {
          ...(base.writer ?? {}),
          ...(override.writer ?? {}),
        }
      : undefined;

  const mergedIntentGuard =
    base.intentGuard || override.intentGuard
      ? {
          ...(base.intentGuard ?? {}),
          ...(override.intentGuard ?? {}),
        }
      : undefined;

  const mergedSubagents =
    base.subagents || override.subagents
      ? {
          ...base.subagents,
          ...override.subagents,
          ...(base.subagents?.coding || override.subagents?.coding
            ? { coding: { ...base.subagents?.coding, ...override.subagents?.coding } }
            : {}),
          ...(base.subagents?.exploration || override.subagents?.exploration
            ? { exploration: { ...base.subagents?.exploration, ...override.subagents?.exploration } }
            : {}),
        }
      : undefined;

  const researchMode = override.researchMode ?? base.researchMode;

  return {
    defaults: {
      ...base.defaults,
      ...(override.defaults ?? {}),
    },
    roles,
    docs: {
      ...base.docs,
      ...(override.docs ?? {}),
    },
    ...(researchMode ? { researchMode } : {}),
    ...(mergedSubagents ? { subagents: mergedSubagents } : {}),
    ...(mergedIntentGuard ? { intentGuard: mergedIntentGuard } : {}),
    exemplars: { ...base.exemplars, ...override.exemplars },
    ...(mergedReview ? { review: mergedReview } : {}),
    ...(mergedWriter ? { writer: mergedWriter } : {}),
    ...(mergedGuides ? { guides: mergedGuides } : {}),
    ...(mergedLint ? { lint: mergedLint } : {}),
    ...(mergedScan ? { scan: mergedScan } : {}),
  };
}

export function stripMarkdownFrontmatter(content: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n+/.exec(content);
  return (match ? content.slice(match[0].length) : content).trim();
}

export function resolveGuidePath(repoRoot: string, guidePath: string): string {
  const expanded = guidePath.startsWith("~/")
    ? path.join(os.homedir(), guidePath.slice(2))
    : guidePath;
  return path.isAbsolute(expanded) ? expanded : path.resolve(repoRoot, expanded);
}

export function normalizeGuidePaths(value?: GuidePathConfig): string[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

export async function loadGuideFile(
  repoRoot: string,
  guidePath?: string,
): Promise<string | null> {
  if (!guidePath) return null;
  const resolved = resolveGuidePath(repoRoot, guidePath);
  const content = await readTextIfExists(resolved);
  if (content === null) {
    throw new Error(`Configured guide file not found: "${guidePath}" (resolved to ${resolved}).`);
  }
  return stripMarkdownFrontmatter(content);
}

export interface ResolvedLayeredGuides {
  product: string | null;
  taste: string | null;
  editorial: string | null;
  plan: string | null;
  writer: string | null;
  review: string | null;
  surface: string | null;
}

async function loadLayeredSlot(params: {
  repoRoot: string;
  autoCandidates: string[];
  explicitPaths: string[];
  validatePath?: (file: string) => Promise<void>;
  legacyAutoCandidates?: string[];
}): Promise<string | null> {
  const seen = new Set<string>();
  const chunks: string[] = [];

  for (const [index, candidate] of params.autoCandidates.entries()) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const legacy = params.legacyAutoCandidates?.[index];
    const raw = await readTextIfExists(resolved) ?? (legacy ? await readTextIfExists(legacy) : null);
    if (raw !== null) {
      await params.validatePath?.(resolved);
      const cleaned = stripMarkdownFrontmatter(raw);
      if (cleaned) chunks.push(cleaned);
    }
  }

  for (const rawPath of params.explicitPaths) {
    const resolved = resolveGuidePath(params.repoRoot, rawPath);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const raw = await readTextIfExists(resolved);
    if (raw === null) {
      throw new Error(`Configured guide file not found: "${rawPath}" (resolved to ${resolved}).`);
    }
    await params.validatePath?.(resolved);
    const cleaned = stripMarkdownFrontmatter(raw);
    if (cleaned) chunks.push(cleaned);
  }

  return chunks.length > 0 ? chunks.join("\n\n") : null;
}

export async function resolveProductGuide(
  repoRoot: string,
  config: ProserConfig,
  globalDir?: string,
): Promise<string | null> {
  return loadLayeredSlot({
    repoRoot,
    autoCandidates: guideDirs(repoRoot, globalDir).map((dir) => path.join(dir, "PRODUCT.md")),
    explicitPaths: normalizeGuidePaths(config.guides?.product),
    async validatePath(file) {
      const name = path.basename(await realpath(file));
      if (!/\.mdx?$/i.test(name) || /^(?:shadow-rubric|AGENTS|CLAUDE|SKILL)\.mdx?$/i.test(name)) {
        throw new Error("Product context must come from an editorial Markdown guide.");
      }
    },
  });
}

export async function resolveTasteGuide(
  repoRoot: string,
  config: ProserConfig,
  globalDir?: string,
): Promise<string | null> {
  return loadLayeredSlot({
    repoRoot,
    autoCandidates: guideDirs(repoRoot, globalDir).map((dir) => path.join(dir, "TASTE.md")),
    explicitPaths: normalizeGuidePaths(config.guides?.taste),
  });
}

export async function resolveWriterGuide(
  repoRoot: string,
  config: ProserConfig,
  globalDir?: string,
): Promise<string | null> {
  return loadLayeredSlot({
    repoRoot,
    autoCandidates: guideDirs(repoRoot, globalDir).map((dir) => path.join(dir, "WRITER.md")),
    explicitPaths: normalizeGuidePaths(config.guides?.writer),
  });
}

export async function resolveReviewGuide(
  repoRoot: string,
  config: ProserConfig,
  globalDir?: string,
): Promise<string | null> {
  return loadLayeredSlot({
    repoRoot,
    autoCandidates: guideDirs(repoRoot, globalDir).map((dir) => path.join(dir, "REVIEW.md")),
    explicitPaths: [
      ...normalizeGuidePaths(config.guides?.review),
      ...normalizeGuidePaths(config.guides?.coldReader),
    ],
  });
}

export async function resolveSurfaceGuide(
  repoRoot: string,
  config: ProserConfig,
  surface: DocSurface,
  globalDir?: string,
): Promise<string | null> {
  const safeSurface = surface.replace(/[^a-zA-Z0-9_-]/g, "");
  const autoCandidates = safeSurface
    ? guideDirs(repoRoot, globalDir).map((dir) => path.join(dir, "surfaces", `${safeSurface}.md`))
    : [];
  return loadLayeredSlot({
    repoRoot,
    autoCandidates,
    explicitPaths: normalizeGuidePaths(config.guides?.surfaces?.[surface]),
  });
}

export async function resolveLayeredGuides(
  repoRoot: string,
  config: ProserConfig,
  surface: DocSurface,
  options?: { globalDir?: string },
): Promise<ResolvedLayeredGuides> {
  const globalDir = options?.globalDir;
  const dirs = guideDirs(repoRoot, globalDir);
  const autoNamed = (fileName: string): string[] => dirs.map((dir) => path.join(dir, fileName));

  const [product, taste, editorial, plan, writer, review, surfaceGuide] = await Promise.all([
    resolveProductGuide(repoRoot, config, globalDir),
    resolveTasteGuide(repoRoot, config, globalDir),
    loadLayeredSlot({
      repoRoot,
      autoCandidates: autoNamed("EDITORIAL.md"),
      legacyAutoCandidates: autoNamed("CURATOR.md"),
      explicitPaths: config.guides?.editorial !== undefined
        ? normalizeGuidePaths(config.guides.editorial)
        : [...normalizeGuidePaths(config.guides?.curator), ...normalizeGuidePaths(config.guides?.planner)],
    }),
    loadLayeredSlot({
      repoRoot,
      autoCandidates: autoNamed("PLANS.md"),
      explicitPaths: normalizeGuidePaths(config.guides?.plan),
    }),
    resolveWriterGuide(repoRoot, config, globalDir),
    resolveReviewGuide(repoRoot, config, globalDir),
    resolveSurfaceGuide(repoRoot, config, surface, globalDir),
  ]);

  return {
    product,
    taste,
    editorial,
    plan,
    writer,
    review,
    surface: surfaceGuide,
  };
}

export function resolvePlanLintOptions(
  config: ProserConfig,
  _surface?: DocSurface,
): ProserLintConfig {
  const lint = config.lint ?? {};
  return {
    requireFrontmatter: lint.requireFrontmatter ?? false,
    requireDefaultSections: lint.requireDefaultSections ?? false,
    forbidImperativeHeadings: lint.forbidImperativeHeadings ?? false,
    requireCoreTakeaways: lint.requireCoreTakeaways ?? false,
    maxTakeawaysPerSection: lint.maxTakeawaysPerSection ?? 4,
    // Output prose em-dash rules do not need to reject internal briefs unless explicitly requested.
    forbidEmDash: lint.forbidPlanEmDash ?? false,
    maxPlanLines: lint.maxPlanLines ?? 140,
    ...(lint.bannedPatterns ? { bannedPatterns: lint.bannedPatterns } : {}),
  };
}

export function resolveStaticScanOptions(config: ProserConfig): StaticScanOptions {
  return {
    forbidEmDash: config.lint?.forbidEmDash ?? false,
    forbidHeadingTrailingPeriod: config.lint?.forbidHeadingTrailingPeriod,
    headingKeywords: config.lint?.headingKeywords,
    repeatedOpenerMinRun: config.lint?.repeatedOpenerMinRun ?? 3,
    ...(config.lint?.bannedPatterns ? { bannedPatterns: config.lint.bannedPatterns } : {}),
    coldOpenJargon: config.lint?.coldOpenJargon,
    maxParagraphWords: config.lint?.maxParagraphWords ?? 85,
    ...(config.scan?.include ? { include: config.scan.include } : {}),
    ...(config.scan?.exclude ? { exclude: config.scan.exclude } : {}),
  };
}

export function resolveResearchMode(
  config: ProserConfig,
  override?: ResearchMode,
): ResearchMode {
  return override ?? config.researchMode ?? "auto";
}

export async function loadConfig(repoRoot: string): Promise<ProserConfig> {
  let config = createDefaultConfig();

  const configPaths = [
    ...getGlobalProserDirs().map((dir) => path.join(dir, "config.json")),
    getRepoConfigPath(repoRoot),
  ];
  for (const file of configPaths) {
    const raw = await readTextIfExists(file);
    if (raw) config = mergeConfigs(config, JSON.parse(raw) as Partial<ProserConfig>);
  }

  return config;
}

export function isForbiddenDocPath(rel: string): boolean {
  return rel === ".proser/config.json" || rel === ".proser/state" || rel.startsWith(".proser/state/");
}

export async function resolveRepoPath(repoRoot: string, value: string): Promise<string> {
  if (!value.trim() || path.isAbsolute(value)) throw new Error(`Path must be repo-relative: ${value}`);
  const root = await realpath(repoRoot);
  const absolute = path.resolve(repoRoot, value);
  const relative = path.relative(path.resolve(repoRoot), absolute).split(path.sep).join("/");
  if (!relative || relative === ".." || relative.startsWith("../") || isForbiddenDocPath(relative)) throw new Error(`Unsafe document path: ${value}`);
  let current = absolute;
  const suffix: string[] = [];
  while (true) {
    try { current = path.join(await realpath(current), ...suffix.reverse()); break; }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const parent = path.dirname(current);
      if (parent === current) throw err;
      suffix.push(path.basename(current)); current = parent;
    }
  }
  const realRel = path.relative(root, current).split(path.sep).join("/");
  if (!realRel || realRel === ".." || realRel.startsWith("../") || path.isAbsolute(realRel) || isForbiddenDocPath(realRel)) throw new Error(`Unsafe document path: ${value}`);
  return realRel;
}

export async function updateRepoDocConfig(repoRoot: string, docKeyOrPath: string, patch: Partial<DocConfig>): Promise<{ slug: string; entry: DocConfig }> {
  return withDocLock(repoRoot, "config.json", async () => {
    const raw = await readTextIfExists(getRepoConfigPath(repoRoot));
    const repo = raw ? JSON.parse(raw) as Partial<ProserConfig> : {};
    const config = { ...createDefaultConfig(), docs: repo.docs ?? {} };
    const { slug, entry } = resolveDocEntry(config, docKeyOrPath);
    const safePatch: Partial<DocConfig> = {};
    for (const key of ["target", "surface", "plan", "exemplar", "peerDocs"] as const) {
      if (patch[key] !== undefined) Object.assign(safePatch, { [key]: patch[key] });
    }
    const updated = { ...entry, ...safePatch };
    const target = await resolveRepoPath(repoRoot, updated.target);
    const plan = updated.plan !== undefined ? await resolveRepoPath(repoRoot, updated.plan) : undefined;
    if (plan === target) throw new Error("The plan must not equal the target document.");
    if (updated.exemplar !== undefined) await resolveRepoPath(repoRoot, updated.exemplar);
    for (const peer of updated.peerDocs ?? []) await resolveRepoPath(repoRoot, peer);
    repo.docs = { ...(repo.docs ?? {}), [slug]: updated };
    await writeFileAtomic(getRepoConfigPath(repoRoot), `${JSON.stringify(repo, null, 2)}\n`);
    return { slug, entry: updated };
  }, 5_000);
}

export async function removeRepoDocConfig(
  repoRoot: string,
  docKeyOrPath: string,
): Promise<{ slug: string; removed: boolean }> {
  return withDocLock(repoRoot, "config.json", async () => {
    const raw = await readTextIfExists(getRepoConfigPath(repoRoot));
    const repo = raw ? (JSON.parse(raw) as Partial<ProserConfig>) : {};
    const docs = { ...(repo.docs ?? {}) };
    const normalized = docKeyOrPath.replace(/\\/g, "/").replace(/^\.\//, "");
    const slugCandidate = slugifyDoc(normalized);
    const matchKey =
      (docs[docKeyOrPath] ? docKeyOrPath : undefined) ??
      Object.entries(docs).find(
        ([, entry]) => entry.target.replace(/\\/g, "/").replace(/^\.\//, "") === normalized,
      )?.[0] ??
      (docs[slugCandidate] ? slugCandidate : undefined);
    if (!matchKey) {
      return { slug: slugCandidate, removed: false };
    }
    delete docs[matchKey];
    repo.docs = docs;
    await writeFileAtomic(getRepoConfigPath(repoRoot), `${JSON.stringify(repo, null, 2)}\n`);
    return { slug: matchKey, removed: true };
  }, 5_000);
}

export async function saveConfig(repoRoot: string, config: ProserConfig): Promise<void> {
  await writeFileAtomic(getRepoConfigPath(repoRoot), `${JSON.stringify(config, null, 2)}\n`);
}

export function applyModelOverride(
  config: ProserConfig,
  override?: ModelOverrideOptions,
): ProserConfig {
  if (!override?.provider && !override?.model) {
    return config;
  }
  return {
    ...config,
    defaults: {
      ...config.defaults,
      ...(override.provider ? { provider: override.provider } : {}),
      ...(override.model ? { model: override.model } : {}),
    },
  };
}

export function resolveRoleConfig(
  config: ProserConfig,
  role: RoleName,
  override?: ModelOverrideOptions,
): ResolvedRoleModelConfig {
  const roleCfg = config.roles[role] ?? {};
  const critic = role === "lintScanner" || role === "lintModerator" ? config.roles.critic : undefined;
  const provider = roleCfg.provider ?? critic?.provider ?? override?.provider ?? config.defaults.provider;
  const model = roleCfg.model ?? critic?.model ?? override?.model ?? config.defaults.model;
  const missing: ("provider" | "model")[] = [];
  if (!provider) missing.push("provider");
  if (!model) missing.push("model");
  if (missing.length > 0) {
    throw new MissingModelConfigError(role, missing);
  }
  return {
    provider: provider!,
    model: model!,
    reasoning: roleCfg.reasoning ?? critic?.reasoning ?? DEFAULT_ROLE_REASONING[role],
  };
}

export function documentBaselineSlug(
  preferred: string,
  target: string,
  docs: Record<string, { target: string }>,
): string {
  const owned = Object.entries(docs).find(([, doc]) => doc.target === target)?.[0];
  if (owned) return owned;
  if (!Object.hasOwn(docs, preferred)) return preferred;
  const base = preferred + "-" + sha256(target).slice(0, 16);
  let candidate = base;
  for (let index = 2; Object.hasOwn(docs, candidate); index++) candidate = base + "-" + index;
  return candidate;
}

export function resolveDocEntry(
  config: ProserConfig,
  docKeyOrPath: string,
): { slug: string; entry: DocConfig } {
  if (config.docs[docKeyOrPath]) {
    return { slug: docKeyOrPath, entry: config.docs[docKeyOrPath] };
  }

  const normalized = docKeyOrPath.replace(/\\/g, "/").replace(/^\.\//, "");
  for (const [slug, entry] of Object.entries(config.docs)) {
    if (entry.target.replace(/\\/g, "/").replace(/^\.\//, "") === normalized) {
      return { slug, entry };
    }
  }

  const slug = documentBaselineSlug(slugifyDoc(normalized), normalized, config.docs);

  return {
    slug,
    entry: {
      target: normalized,
      surface: inferSurface(normalized),
      plan: `.proser/plans/${slug}.plan.md`,
    },
  };
}

export async function initWorkspace(
  repoRoot: string,
  options?: {
    targetDoc?: string;
    surface?: DocSurface;
    plan?: string;
    researchMode?: ResearchMode;
    provider?: string;
    model?: string;
  },
): Promise<{ config: ProserConfig; docSlug?: string }> {
  const proserDir = getProserDir(repoRoot);
  await mkdir(path.join(proserDir, "plans"), { recursive: true });
  await ensureProserStateDir(repoRoot);

  const existingRaw = await readTextIfExists(getRepoConfigPath(repoRoot));
  let config = existingRaw
    ? mergeConfigs(createDefaultConfig(), JSON.parse(existingRaw) as Partial<ProserConfig>)
    : createDefaultConfig();

  if (options?.provider) {
    config.defaults.provider = options.provider;
  }
  if (options?.model) {
    config.defaults.model = options.model;
  }
  if (options?.researchMode) {
    config.researchMode = options.researchMode;
  }

  let docSlug: string | undefined;
  if (options?.targetDoc) {
    const normalized = options.targetDoc.replace(/\\/g, "/").replace(/^\.\//, "");
    docSlug = slugifyDoc(normalized);
    config.docs[docSlug] = {
      target: normalized,
      surface: options.surface ?? inferSurface(normalized),
      plan: options.plan ?? `.proser/plans/${docSlug}.plan.md`,
    };
  }

  await saveConfig(repoRoot, config);
  return { config, docSlug };
}

export function resolveCrossFamilyRoleConfig(
  config: ProserConfig,
  role: "writer" | "critic" | "lintScanner" | "lintModerator",
  avoidProvider: string | readonly string[] | undefined,
  availablePiModels: readonly { provider: string; id: string }[],
  surface?: DocSurface,
  preferCrossFamily = false,
): ResolvedRoleModelConfig {
  const pinned = config.roles[role];
  const pinnedReviewer = (role === "lintScanner" || role === "lintModerator") ? config.roles.critic : undefined;
  const avoided = [avoidProvider].flat();
  const alternate = preferCrossFamily && !pinned?.provider && !pinned?.model &&
    !pinnedReviewer?.provider && !pinnedReviewer?.model
    ? availablePiModels.find(model => !avoided.includes(model.provider))
    : undefined;
  if (alternate) return {
    provider: alternate.provider,
    model: alternate.id,
    reasoning: pinned?.reasoning ?? DEFAULT_ROLE_REASONING[role],
  };
  const fallback = !pinned?.provider && !pinned?.model && (!config.defaults.provider || !config.defaults.model)
    ? (availablePiModels.find(model => ![avoidProvider].flat().includes(model.provider)) ?? availablePiModels[0])
    : undefined;
  const resolved = resolveRoleConfig(config, role, fallback && {
    provider: fallback.provider,
    model: fallback.id,
  });
  if (!pinned?.reasoning && role === "writer" &&
      (surface === "landing" || surface === "readme" || surface === "start-here")) {
    resolved.reasoning = "medium";
  }
  return resolved;
}
