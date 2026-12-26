import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { lintPlan } from "../plan/linter.js";
import type { ProserConfig, RepoGuidePromotionTarget } from "../types.js";
import { resolveStaticScanOptions } from "./config.js";
import { readTextIfExists, writeFileAtomic } from "./fs.js";

import { checkGuideWriteHygiene, readWorkspaceEditorialGuides } from "./guide-hygiene.js";

export async function validateAndWriteProserGuide(params: {
  repoRoot: string;
  config: ProserConfig;
  relativeFile: string;
  content: string;
  dryRun?: boolean;
}): Promise<{ ok: true; absolutePath: string; changed: boolean; warnings: string[] } | { ok: false; error: string }> {
  const guideRoot = path.join(params.repoRoot, ".proser");
  const absolutePath = path.join(guideRoot, params.relativeFile);
  const targets = Object.values(params.config.docs).map(doc => path.resolve(params.repoRoot, doc.target));
  const canonicalGuide = targets.length ? await realpath(absolutePath).catch(() => undefined) : undefined;
  const canonicalTargets = canonicalGuide
    ? await Promise.all(targets.map(target => realpath(target).catch(() => undefined)))
    : [];
  if (targets.includes(absolutePath) || (canonicalGuide && canonicalTargets.includes(canonicalGuide))) {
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

  const warnings = checkGuideWriteHygiene(
    params.relativeFile, params.content, await readWorkspaceEditorialGuides(params.repoRoot),
  );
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
  if (changed && !params.dryRun) await writeFileAtomic(absolutePath, content);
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

export interface GuideIntegration {
  content: string;
  basedOn: string | null;
}

function isOrientationTarget(target: RepoGuidePromotionTarget): boolean {
  return target === "taste" || target === "surface";
}

function isPlausibleOrientation(content: string, existing: string | null): boolean {
  const [heading, ...lines] = content.split("\n");
  const prose = lines.find((line) => /^[ \t]*[\p{L}\p{N}]/u.test(line))?.trim();
  if (!/^#{1,6}[ \t]+\S/.test(heading) || !prose || content.includes("\u2014")) return false;
  if (/^(?:here(?: is| are|'s)\b|sure\b|certainly\b|of course\b|(?:the )?(?:revised|updated) guide\b)/i.test(prose)) return false;

  const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const before = words(existing ?? "");
  if (before.length < 20) return true;
  const after = words(content);
  const originalTerms = new Set(before.filter((word) => word.length >= 4));
  const revisedTerms = new Set(after);
  const sharedTerms = [...originalTerms].filter((word) => revisedTerms.has(word)).length;
  return after.length >= before.length / 2 && sharedTerms >= originalTerms.size / 3;
}

export async function writeRepoGuideRule(
  repoRoot: string,
  config: ProserConfig,
  target: RepoGuidePromotionTarget,
  entry: { title: string; rule: string; surface?: string },
  previous?: { title: string; rule: string; target?: RepoGuidePromotionTarget; surface?: string },
  integration?: GuideIntegration,
  source?: GuideIntegration,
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

  const woven = integration?.content.trim();
  const useWoven = isOrientationTarget(target) && integration?.basedOn === existing &&
    woven && woven !== existing?.trim() && isPlausibleOrientation(woven, existing) && !woven.includes(block);

  async function writeGuide(fallbackContent?: string) {
    if (useWoven && woven) {
      const result = await validateAndWriteProserGuide({ repoRoot, config, relativeFile, content: woven });
      if (result.ok) return result;
    }
    if (fallbackContent === undefined) {
      return { ok: false as const, error: `The promoted rule has changed in ${relativeFile}.` };
    }
    return validateAndWriteProserGuide({ repoRoot, config, relativeFile, content: fallbackContent });
  }

  if (previous && previousMeta?.relativeFile === relativeFile) {
    const current = `\n${existing?.replace(/\r\n/g, "\n").trimEnd() ?? ""}\n`;
    const prior = `\n${formatTasteRule(previous.title, previous.rule)}\n`;
    if (!current.includes(prior)) {
      return writeGuide(isOrientationTarget(target) || current.includes(`\n${block}\n`) ? content : undefined);
    }
    content = current.replace(prior, () => `\n${block}\n`).trim();
    return writeGuide(content);
  }

  if (previous && previousMeta && previousMeta.relativeFile !== relativeFile) {
    const previousFile = previousMeta.relativeFile;
    const previousExisting = await readTextIfExists(path.join(repoRoot, ".proser", previousFile));
    const cleanedPrevious = previousExisting !== null
      ? removeGuideBlock(previousExisting, formatTasteRule(previous.title, previous.rule))
      : null;
    if (cleanedPrevious === null && !isOrientationTarget(previousTarget)) {
      return { ok: false as const, error: `The promoted rule has changed in ${previousFile}.` };
    }
    const sourceContent = source?.content.trim();
    const sourceRewrite = cleanedPrevious === null && source?.basedOn === previousExisting &&
      sourceContent && isPlausibleOrientation(sourceContent, previousExisting)
      ? { repoRoot, config, relativeFile: previousFile, content: sourceContent }
      : undefined;
    const validSource = sourceRewrite && (await validateAndWriteProserGuide({ ...sourceRewrite, dryRun: true })).ok;
    const writeNew = await writeGuide(content);
    if (!writeNew.ok) return writeNew;
    if (cleanedPrevious !== null) {
      await writeFileAtomic(path.join(repoRoot, ".proser", previousFile), `${cleanedPrevious}\n`);
    } else if (validSource) {
      const result = await validateAndWriteProserGuide(sourceRewrite);
      if (!result.ok) return result;
    }
    return writeNew;
  }

  return writeGuide(content);
}

export async function writeRepoTasteRule(
  repoRoot: string,
  config: ProserConfig,
  entry: { title: string; rule: string },
  previous?: { title: string; rule: string; target?: RepoGuidePromotionTarget; surface?: string },
) {
  return writeRepoGuideRule(repoRoot, config, "taste", entry, previous);
}
