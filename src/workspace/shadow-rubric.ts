import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { DocSurface, ShadowRubricEntry, ShadowRubricMutation } from "../types.js";
import { getProserDir } from "./config.js";
import { readTextIfExists, withDocLock, writeFileAtomic } from "./fs.js";

const execFileAsync = promisify(execFile);
const MAX_ACTIVE_CHECKS = 15;
export const DEFAULT_REVIEWER_RUBRIC_LIMIT = 8;
export const MIN_REVIEWER_RUBRIC_LIMIT = 5;

function normalize(value: string | undefined): string {
  return value?.trim().replace(/\s+/g, " ").toLowerCase() ?? "";
}

const SHADOW_CONTAMINATION_PATTERNS: readonly RegExp[] = [
  /`[^`]+`/,
  /(?:^|[\s(])--[a-z0-9][a-z0-9-]*/i,
  /https?:\/\//i,
  /(?:^|[\s("'])\.{0,2}\/[a-z0-9._-]+(?:\/[a-z0-9._-]+)*/i,
  /(?:^|[\s("'])\.[a-z][a-z0-9]{1,8}\b/i,
  /[\w-]\.(?:md|mdx|ts|tsx|js|jsx|mjs|cjs|json|ya?ml|toml|sql|proto|astro|vd|puddle|env|sh|go|rs|py|txt|cfg|conf|ini|lock|log)\b/i,
  /"[^"\n]*\s+[^"\n]*"/,
];

export function isDomainContaminatedShadowText(value: string | undefined): boolean {
  if (!value) return false;
  return SHADOW_CONTAMINATION_PATTERNS.some((pattern) => pattern.test(value));
}

export function applyShadowMutations(
  entries: readonly ShadowRubricEntry[],
  mutations: readonly ShadowRubricMutation[],
  updatedAt = new Date().toISOString(),
): ShadowRubricEntry[] {
  const next = new Map(entries.map((entry) => [entry.id, entry]));
  const counted = new Set<string>();

  function recordEvidence(entry: ShadowRubricEntry): void {
    const evidenceCount = entry.evidenceCount + (counted.has(entry.id) ? 0 : 1);
    counted.add(entry.id);
    next.set(entry.id, {
      ...entry,
      evidenceCount,
      confidence: evidenceCount / (evidenceCount + 1),
      status: evidenceCount >= 2 ? "active" : "hypothesis",
      updatedAt,
    });
  }

  for (const mutation of mutations) {
    if (mutation.kind === "add_hypothesis") {
      const { entry } = mutation;
      const axis = normalize(entry.axis);
      const low = normalize(entry.lowPoleRejected);
      const high = normalize(entry.highPoleRejected);
      if (!entry.id.trim() || !axis || !entry.targetSweetSpot.trim() || (!low && !high)) continue;
      if ([entry.axis, entry.lowPoleRejected, entry.highPoleRejected, entry.targetSweetSpot].some(isDomainContaminatedShadowText)) {
        continue;
      }
      const duplicate = [...next.values()].some((existing) =>
        normalize(existing.axis) === axis ||
        (low && high && normalize(existing.lowPoleRejected) === low &&
          normalize(existing.highPoleRejected) === high),
      );
      if (next.has(entry.id) || duplicate) continue;
      const { lowPoleRejected, highPoleRejected, ...fields } = entry;
      recordEvidence({
        ...fields,
        ...(low && lowPoleRejected ? { lowPoleRejected: lowPoleRejected.trim() } : {}),
        ...(high && highPoleRejected ? { highPoleRejected: highPoleRejected.trim() } : {}),
        status: "hypothesis",
        evidenceCount: 0,
        confidence: 0,
        updatedAt,
      });
      continue;
    }

    const entry = next.get(mutation.id);
    if (!entry || entry.status === "promoted") continue;

    switch (mutation.kind) {
      case "reinforce":
        recordEvidence(entry);
        break;
      case "narrow_axis": {
        const pole = mutation.pole === "low" ? "lowPoleRejected" : "highPoleRejected";
        const opposite = mutation.pole === "low" ? "highPoleRejected" : "lowPoleRejected";
        const rejected = mutation.rejected.trim();
        const targetSweetSpot = mutation.targetSweetSpot.trim();
        if (entry[pole] || !entry[opposite] || !rejected || !targetSweetSpot ||
            normalize(rejected) === normalize(entry[opposite]) ||
            isDomainContaminatedShadowText(rejected) ||
            isDomainContaminatedShadowText(targetSweetSpot)) break;
        recordEvidence({ ...entry, [pole]: rejected, targetSweetSpot });
        break;
      }
      case "flag_conflict": {
        const reason = mutation.reason.trim();
        const conflicts = entry.conflicts ?? [];
        if (reason && !isDomainContaminatedShadowText(reason) &&
            !conflicts.some((conflict) => normalize(conflict) === normalize(reason))) {
          next.set(entry.id, { ...entry, conflicts: [...conflicts, reason], updatedAt });
        }
        break;
      }
    }
  }
  return [...next.values()];
}

export function selectActiveShadowChecks(entries: readonly ShadowRubricEntry[]): ShadowRubricEntry[] {
  return entries
    .filter((entry) => entry.status === "active")
    .sort((a, b) => b.evidenceCount - a.evidenceCount ||
      b.confidence - a.confidence || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    .slice(0, MAX_ACTIVE_CHECKS);
}

function tokenizeForOverlap(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length >= 4),
  );
}

export function selectRelevantShadowChecks(
  entries: readonly ShadowRubricEntry[],
  options: {
    surface: DocSurface;
    opening?: string;
    maxEntries?: number;
    relevanceScores?: ReadonlyMap<string, number>;
  },
): ShadowRubricEntry[] {
  const limit = Math.max(
    MIN_REVIEWER_RUBRIC_LIMIT,
    Math.min(DEFAULT_REVIEWER_RUBRIC_LIMIT, options.maxEntries ?? DEFAULT_REVIEWER_RUBRIC_LIMIT),
  );
  const active = entries
    .filter((entry) => entry.status === "active")
    .sort((a, b) => b.evidenceCount - a.evidenceCount ||
      b.confidence - a.confidence || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));

  if (active.length <= limit) {
    return active;
  }

  const normalizedSurface = normalize(options.surface);
  const openingTokens = options.opening ? tokenizeForOverlap(options.opening) : new Set<string>();

  const scoreEntry = (entry: ShadowRubricEntry): number => {
    const classifierScore = options.relevanceScores?.get(entry.id);
    const surfaces = (entry.surfaces ?? []).map((s) => normalize(s)).filter(Boolean);
    const surfaceBonus =
      surfaces.length === 0
        ? 1
        : surfaces.includes(normalizedSurface)
          ? 3
          : 0;

    let overlapBonus = 0;
    if (openingTokens.size > 0) {
      const entryTokens = tokenizeForOverlap(
        `${entry.axis} ${entry.targetSweetSpot} ${entry.lowPoleRejected ?? ""} ${entry.highPoleRejected ?? ""}`,
      );
      let hits = 0;
      for (const token of entryTokens) {
        if (openingTokens.has(token)) hits++;
      }
      overlapBonus = Math.min(1, hits * 0.2);
    }

    if (classifierScore !== undefined && Number.isFinite(classifierScore)) {
      return classifierScore * 4 + surfaceBonus * 0.5 + entry.confidence * 0.5;
    }

    return surfaceBonus * 2 + Math.min(entry.evidenceCount, 10) * 0.5 + entry.confidence + overlapBonus;
  };

  return [...active]
    .sort((a, b) =>
      scoreEntry(b) - scoreEntry(a) ||
      b.evidenceCount - a.evidenceCount ||
      b.confidence - a.confidence ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      a.id.localeCompare(b.id),
    )
    .slice(0, limit);
}

export function renderShadowRubricForReviewer(entries: readonly ShadowRubricEntry[]): string {
  if (entries.length === 0) return "";
  return entries
    .flatMap((entry) => [
      `- **${entry.axis}** (${entry.evidenceCount} evidence): ${entry.targetSweetSpot}`,
      ...(entry.lowPoleRejected ? [`  - Low pole rejected: ${entry.lowPoleRejected}`] : []),
      ...(entry.highPoleRejected ? [`  - High pole rejected: ${entry.highPoleRejected}`] : []),
      ...(entry.conflicts ?? []).map((reason) => `  - Conflict: ${reason}`),
    ])
    .join("\n");
}

export function listShadowRubricEntries(entries: readonly ShadowRubricEntry[]): Array<{
  entry: ShadowRubricEntry;
  readyForPromotion: boolean;
}> {
  return entries
    .filter((entry) => entry.status !== "promoted")
    .sort((a, b) =>
      b.evidenceCount - a.evidenceCount ||
      b.confidence - a.confidence ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      a.id.localeCompare(b.id),
    )
    .map((entry) => ({
      entry,
      readyForPromotion: entry.evidenceCount >= 2,
    }));
}

export function dismissShadowEntry(
  entries: readonly ShadowRubricEntry[],
  id: string,
): { entries: ShadowRubricEntry[]; removed: ShadowRubricEntry | null } {
  const targetId = id.trim();
  const removed = entries.find((entry) => entry.id === targetId) ?? null;
  if (!removed) {
    return { entries: [...entries], removed: null };
  }
  return {
    entries: entries.filter((entry) => entry.id !== targetId),
    removed,
  };
}

export function markShadowEntryPromoted(
  entries: readonly ShadowRubricEntry[],
  id: string,
  updatedAt = new Date().toISOString(),
): { entries: ShadowRubricEntry[]; promoted: ShadowRubricEntry | null } {
  const targetId = id.trim();
  let promoted: ShadowRubricEntry | null = null;
  const next = entries.map((entry) => {
    if (entry.id !== targetId) return entry;
    promoted = { ...entry, status: "promoted", updatedAt };
    return promoted;
  });
  return { entries: next, promoted };
}

export function renderShadowRubric(entries: readonly ShadowRubricEntry[]): string {
  const sections = ["# Shadow Rubric"];
  const active = selectActiveShadowChecks(entries);
  const hypotheses = entries.filter((entry) => entry.status === "hypothesis");

  for (const [title, checks] of [
    ["Active scoring checks", active],
    ["Hypotheses (watch only)", hypotheses],
  ] as const) {
    if (!checks.length) continue;
    const lines = checks.flatMap((entry) => [
      `- **${entry.axis}** (${entry.evidenceCount} evidence): ${entry.targetSweetSpot}`,
      ...(entry.lowPoleRejected ? [`  - Low pole rejected: ${entry.lowPoleRejected}`] : []),
      ...(entry.highPoleRejected ? [`  - High pole rejected: ${entry.highPoleRejected}`] : []),
      ...(entry.conflicts ?? []).map((reason) => `  - Conflict: ${reason}`),
    ]);
    sections.push(`## ${title}\n\n${lines.join("\n")}`);
  }
  return `${sections.join("\n\n")}\n`;
}

export async function loadShadowRubric(repoRoot: string): Promise<ShadowRubricEntry[]> {
  const raw = await readTextIfExists(path.join(getProserDir(repoRoot), "shadow-rubric.json"));
  return raw === null ? [] : JSON.parse(raw) as ShadowRubricEntry[];
}

export async function saveShadowRubric(
  repoRoot: string,
  entries: readonly ShadowRubricEntry[],
): Promise<void> {
  const dir = getProserDir(repoRoot);
  await withDocLock(repoRoot, "shadow-rubric.json", async () => {
    await writeFileAtomic(path.join(dir, "shadow-rubric.json"), `${JSON.stringify(entries, null, 2)}\n`);
    await writeFileAtomic(path.join(dir, "shadow-rubric.md"), renderShadowRubric(entries));
  });
}

export async function mutateShadowRubric(
  repoRoot: string,
  mutations: readonly ShadowRubricMutation[],
  updatedAt = new Date().toISOString(),
): Promise<ShadowRubricEntry[]> {
  const dir = getProserDir(repoRoot);
  return withDocLock(repoRoot, "shadow-rubric.json", async () => {
    const raw = await readTextIfExists(path.join(dir, "shadow-rubric.json"));
    const current = raw === null ? [] : (JSON.parse(raw) as ShadowRubricEntry[]);
    const next = applyShadowMutations(current, mutations, updatedAt);
    await writeFileAtomic(path.join(dir, "shadow-rubric.json"), `${JSON.stringify(next, null, 2)}\n`);
    await writeFileAtomic(path.join(dir, "shadow-rubric.md"), renderShadowRubric(next));
    return next;
  });
}

export function getWriterSnapshotPath(repoRoot: string, docSlug: string): string {
  if (!docSlug || /[/\\]/.test(docSlug)) throw new Error(`Invalid document slug: ${docSlug}`);
  return path.join(getProserDir(repoRoot), "snapshots", `${docSlug}.last.md`);
}

export async function captureManualIdeDiff(
  repoRoot: string,
  docSlug: string,
  target: string,
): Promise<string> {
  const snapshot = getWriterSnapshotPath(repoRoot, docSlug);
  try {
    await execFileAsync("git", [
      "diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color", "--text", "--",
      path.relative(repoRoot, snapshot), path.relative(repoRoot, path.resolve(repoRoot, target)),
    ], { cwd: repoRoot, maxBuffer: 8 * 1024 * 1024 });
    return "";
  } catch (err) {
    const failure = err as { code?: number; stdout?: string };
    if (failure.code === 1 && failure.stdout) {
      return /^@@ /m.test(failure.stdout) ? failure.stdout : "";
    }
    const [before, after] = await Promise.all([
      readTextIfExists(snapshot),
      readTextIfExists(path.resolve(repoRoot, target)),
    ]);
    if (before === null || after === null) return "";
    throw err;
  }
}
