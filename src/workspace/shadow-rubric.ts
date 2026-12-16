import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { DocSurface, ShadowRubricEntry, ShadowRubricMutation } from "../types.js";
import { getProserStateDir, readTextIfExists, withDocLock, writeFileAtomic } from "./fs.js";

const execFileAsync = promisify(execFile);
const MAX_ACTIVE_CHECKS = 15;
export const DEFAULT_REVIEWER_RUBRIC_LIMIT = 8;
export const MIN_REVIEWER_RUBRIC_LIMIT = 5;

function normalize(value: string | undefined): string {
  return value?.trim().replace(/\s+/g, " ").toLowerCase() ?? "";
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
    if (mutation.kind === "add") {
      const { entry } = mutation;
      const title = normalize(entry.title);
      const rule = entry.rule.trim();
      if (!entry.id.trim() || !title || !rule) continue;
      const duplicate = [...next.values()].some((existing) =>
        normalize(existing.title) === title || normalize(existing.rule) === normalize(rule),
      );
      if (next.has(entry.id) || duplicate) continue;
      recordEvidence({
        ...entry,
        title: entry.title.trim(),
        rule,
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
      case "refine": {
        const rule = mutation.rule.trim();
        const title = mutation.title?.trim();
        if (!rule) break;
        recordEvidence({
          ...entry,
          ...(title ? { title } : {}),
          ...(mutation.target ? { target: mutation.target } : {}),
          ...(mutation.surfaces ? { surfaces: mutation.surfaces } : {}),
          rule,
        });
        break;
      }
      case "note": {
        const note = mutation.note.trim();
        const notes = entry.notes ?? [];
        if (note && !notes.some((existing) => normalize(existing) === normalize(note))) {
          next.set(entry.id, { ...entry, notes: [...notes, note], updatedAt });
        }
        break;
      }
      case "drop": {
        next.delete(entry.id);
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

const MAX_TENTATIVE_REVIEWER_CHECKS = 4;

export function selectReviewerShadowChecks(
  entries: readonly ShadowRubricEntry[],
  maxEntries = DEFAULT_REVIEWER_RUBRIC_LIMIT,
): ShadowRubricEntry[] {
  const limit = Math.max(MIN_REVIEWER_RUBRIC_LIMIT, Math.min(DEFAULT_REVIEWER_RUBRIC_LIMIT, maxEntries));
  const active = entries
    .filter((entry) => entry.status === "active")
    .sort((a, b) =>
      b.evidenceCount - a.evidenceCount ||
      b.confidence - a.confidence ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      a.id.localeCompare(b.id),
    );
  const tentative = entries
    .filter((entry) => entry.status === "hypothesis")
    .sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt) ||
      b.confidence - a.confidence ||
      a.id.localeCompare(b.id),
    )
    .slice(0, MAX_TENTATIVE_REVIEWER_CHECKS);

  const selected = active.slice(0, limit);
  const remaining = limit - selected.length;
  if (remaining > 0) {
    selected.push(...tentative.slice(0, remaining));
  }
  return selected;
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
  const tentative = entries
    .filter((entry) => entry.status === "hypothesis")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.confidence - a.confidence || a.id.localeCompare(b.id))
    .slice(0, MAX_TENTATIVE_REVIEWER_CHECKS);
  const pool = [...active, ...tentative];

  if (pool.length <= limit) {
    return pool;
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
    const statusBonus = entry.status === "active" ? 1 : 0;

    let overlapBonus = 0;
    if (openingTokens.size > 0) {
      const entryTokens = tokenizeForOverlap(
        `${entry.title} ${entry.rule} ${(entry.notes ?? []).join(" ")}`,
      );
      let hits = 0;
      for (const token of entryTokens) {
        if (openingTokens.has(token)) hits++;
      }
      overlapBonus = Math.min(1, hits * 0.2);
    }

    if (classifierScore !== undefined && Number.isFinite(classifierScore)) {
      return classifierScore * 4 + surfaceBonus * 0.5 + entry.confidence * 0.5 + statusBonus * 0.5;
    }

    return surfaceBonus * 2 + Math.min(entry.evidenceCount, 10) * 0.5 + entry.confidence + statusBonus + overlapBonus;
  };

  return [...pool]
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
    .flatMap((entry) => {
      const tag = entry.status === "hypothesis" ? " (tentative)" : "";
      const ruleLines = entry.rule.trim().split(/\r?\n/);
      const firstLine = ruleLines[0] ?? "";
      const restLines = ruleLines.slice(1).map((line) => (line.trim() ? `  ${line}` : ""));
      return [
        `- [${entry.id}]${tag} **${entry.title}:** ${firstLine}`,
        ...restLines,
        ...(entry.notes ?? []).map((note) => `  - Context note: ${note}`),
      ];
    })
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
  const sections = ["# Learned Editorial Preferences"];
  const active = selectActiveShadowChecks(entries);
  const hypotheses = entries.filter((entry) => entry.status === "hypothesis");

  for (const [title, checks] of [
    ["Active preferences", active],
    ["Observed once (watch)", hypotheses],
  ] as const) {
    if (!checks.length) continue;
    const lines = checks.flatMap((entry) => [
      `- **${entry.title}** (${entry.evidenceCount} evidence): ${entry.rule}`,
      ...(entry.notes ?? []).map((note) => `  - Note: ${note}`),
    ]);
    sections.push(`## ${title}\n\n${lines.join("\n")}`);
  }
  return `${sections.join("\n\n")}\n`;
}

export async function loadShadowRubric(repoRoot: string): Promise<ShadowRubricEntry[]> {
  const raw = await readTextIfExists(path.join(getProserStateDir(repoRoot), "shadow-rubric.json"));
  return raw === null ? [] : JSON.parse(raw) as ShadowRubricEntry[];
}

export async function withShadowRubricUpdate<T>(
  repoRoot: string,
  update: (
    current: ShadowRubricEntry[],
    save: (entries: readonly ShadowRubricEntry[]) => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  const dir = getProserStateDir(repoRoot);
  return withDocLock(repoRoot, "shadow-rubric.json", async () => {
    const current = await loadShadowRubric(repoRoot);
    return update(current, async (entries) => {
      await writeFileAtomic(path.join(dir, "shadow-rubric.json"), `${JSON.stringify(entries, null, 2)}\n`);
      await writeFileAtomic(path.join(dir, "shadow-rubric.md"), renderShadowRubric(entries));
    });
  }, 5_000);
}

export async function saveShadowRubric(
  repoRoot: string,
  entries: readonly ShadowRubricEntry[],
): Promise<void> {
  await withShadowRubricUpdate(repoRoot, async (_current, save) => save(entries));
}

export async function mutateShadowRubric(
  repoRoot: string,
  mutations: readonly ShadowRubricMutation[],
  updatedAt = new Date().toISOString(),
): Promise<ShadowRubricEntry[]> {
  return withShadowRubricUpdate(repoRoot, async (current, save) => {
    const next = applyShadowMutations(current, mutations, updatedAt);
    await save(next);
    return next;
  });
}

export function getWriterSnapshotPath(repoRoot: string, docSlug: string): string {
  if (!docSlug || /[/\\]/.test(docSlug)) throw new Error(`Invalid document slug: ${docSlug}`);
  return path.join(getProserStateDir(repoRoot), "snapshots", `${docSlug}.last.md`);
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
