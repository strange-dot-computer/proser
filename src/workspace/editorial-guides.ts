import { lstat } from "node:fs/promises";
import path from "node:path";
import { lintPlan } from "../plan/linter.js";
import type { ProserConfig, RepoGuidePromotionTarget } from "../types.js";
import { resolveStaticScanOptions } from "./config.js";
import { readTextIfExists, writeFileAtomic } from "./fs.js";

export async function validateAndWriteProserGuide(params: {
  repoRoot: string;
  config: ProserConfig;
  relativeFile: string;
  content: string;
}): Promise<{ ok: true; absolutePath: string; changed: boolean; warnings: string[] } | { ok: false; error: string }> {
  const guideRoot = path.join(params.repoRoot, ".proser");
  const absolutePath = path.join(guideRoot, params.relativeFile);
  if (
    Object.values(params.config.docs).some(
      (doc) => path.resolve(params.repoRoot, doc.target) === absolutePath,
    )
  ) {
    return { ok: false, error: "The requested guide path is registered as a target document." };
  }

  const lint = lintPlan(
    params.content.replace(/^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/gm, "## $1"),
    {
      forbidEmDash: resolveStaticScanOptions(params.config).forbidEmDash,
    },
  );
  if (!lint.valid) {
    return { ok: false, error: lint.errors.map((issue) => issue.message).join("\n") };
  }

  const parent = path.dirname(absolutePath);
  const directories = parent === guideRoot ? [guideRoot] : [guideRoot, parent];
  for (const directory of directories) {
    const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info && !info.isDirectory()) {
      return { ok: false, error: `Guide directory must be a real directory: ${directory}` };
    }
  }

  const warnings: string[] = [];
  if (params.relativeFile.startsWith("surfaces/")) {
    if (params.content.trimEnd().split("\n").length > 40) {
      warnings.push("This surface guide exceeds 40 lines. Keep guidance short enough to reuse across documents.");
    }
    const stepHeadings = params.content.match(/^ {0,3}#{1,6}\s+(?:step\s+)?\d+[.):]?\s+/gim);
    if ((stepHeadings?.length ?? 0) >= 3) {
      warnings.push("This surface guide prescribes a sequence of sections. Prefer guidance that fits more than one document.");
    }
  }

  const content = `${params.content.trimEnd()}\n`;
  const info = await lstat(absolutePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const changed = !info?.isFile() || await readTextIfExists(absolutePath) !== content;
  if (changed) await writeFileAtomic(absolutePath, content);
  return { ok: true, absolutePath, changed, warnings };
}

export function formatTasteRule(title: string, rule: string): string {
  const [first, ...rest] = rule.trim().split(/\r?\n/);
  return [`- **${title}:** ${first}`, ...rest.map((line) => line.trim() ? `  ${line}` : "")].join("\n");
}

export function appendGuideBlock(existing: string | null, header: string, block: string, separator = "\n"): string {
  const current = existing?.trimEnd();
  if (!current) return `${header}\n\n${block}`;
  if (`\n${current.replace(/\r\n/g, "\n")}\n`.includes(`\n${block}\n`)) return current;
  return `${current}${separator}${block}`;
}

const REPO_GUIDE_META: Record<Exclude<RepoGuidePromotionTarget, "surface">, { relativeFile: string; header: string }> = {
  taste: { relativeFile: "TASTE.md", header: "# Taste" },
  writer: { relativeFile: "WRITER.md", header: "# Writer" },
  review: { relativeFile: "REVIEW.md", header: "# Review" },
  product: { relativeFile: "PRODUCT.md", header: "# Product" },
};

export const SAFE_SURFACE_NAME = /^[a-z0-9][a-z0-9_-]*$/i;

function resolveRepoGuideMeta(
  target: RepoGuidePromotionTarget,
  surface?: string,
): { relativeFile: string; header: string } | null {
  if (target === "surface") {
    const clean = surface?.trim().toLowerCase() ?? "";
    if (!clean || !SAFE_SURFACE_NAME.test(clean)) return null;
    return {
      relativeFile: `surfaces/${clean}.md`,
      header: `# ${clean} surface guide`,
    };
  }
  return REPO_GUIDE_META[target];
}

export function getRepoGuideRelativeFile(target: RepoGuidePromotionTarget, surface?: string): string {
  const meta = resolveRepoGuideMeta(target, surface);
  if (meta) return meta.relativeFile;
  return "TASTE.md";
}

function removeGuideBlock(existing: string, block: string): string | null {
  const current = `\n${existing.replace(/\r\n/g, "\n").trimEnd()}\n`;
  const target = `\n${block}\n`;
  if (!current.includes(target)) return null;
  return current.replace(target, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export async function writeRepoGuideRule(
  repoRoot: string,
  config: ProserConfig,
  target: RepoGuidePromotionTarget,
  entry: { title: string; rule: string; surface?: string },
  previous?: { title: string; rule: string; target?: RepoGuidePromotionTarget; surface?: string },
) {
  const meta = resolveRepoGuideMeta(target, entry.surface);
  if (!meta) {
    return { ok: false as const, error: `Invalid surface guide name: "${entry.surface ?? ""}".` };
  }
  const { relativeFile, header } = meta;
  const existing = await readTextIfExists(path.join(repoRoot, ".proser", relativeFile));
  const block = formatTasteRule(entry.title, entry.rule);
  let content = appendGuideBlock(existing, header, block);
  const previousTarget = previous?.target ?? "taste";
  const previousMeta = previous ? resolveRepoGuideMeta(previousTarget, previous.surface) : null;

  if (previous && previousMeta?.relativeFile === relativeFile) {
    const current = `\n${existing?.replace(/\r\n/g, "\n").trimEnd() ?? ""}\n`;
    const prior = `\n${formatTasteRule(previous.title, previous.rule)}\n`;
    if (!current.includes(prior)) {
      if (current.includes(`\n${block}\n`)) return validateAndWriteProserGuide({ repoRoot, config, relativeFile, content });
      return { ok: false as const, error: `The promoted rule has changed in ${relativeFile}.` };
    }
    content = current.replace(prior, () => `\n${block}\n`).trim();
    return validateAndWriteProserGuide({ repoRoot, config, relativeFile, content });
  }

  if (previous && previousMeta && previousMeta.relativeFile !== relativeFile) {
    const previousFile = previousMeta.relativeFile;
    const previousExisting = await readTextIfExists(path.join(repoRoot, ".proser", previousFile));
    const cleanedPrevious = previousExisting !== null
      ? removeGuideBlock(previousExisting, formatTasteRule(previous.title, previous.rule))
      : null;
    if (cleanedPrevious === null) {
      return { ok: false as const, error: `The promoted rule has changed in ${previousFile}.` };
    }
    const writeNew = await validateAndWriteProserGuide({ repoRoot, config, relativeFile, content });
    if (!writeNew.ok) return writeNew;
    await writeFileAtomic(path.join(repoRoot, ".proser", previousFile), `${cleanedPrevious}\n`);
    return writeNew;
  }

  return validateAndWriteProserGuide({ repoRoot, config, relativeFile, content });
}

export async function writeRepoTasteRule(
  repoRoot: string,
  config: ProserConfig,
  entry: { title: string; rule: string },
  previous?: { title: string; rule: string; target?: RepoGuidePromotionTarget; surface?: string },
) {
  return writeRepoGuideRule(repoRoot, config, "taste", entry, previous);
}
