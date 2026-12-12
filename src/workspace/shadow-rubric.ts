import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { ShadowRubricEntry, ShadowRubricMutation } from "../types.js";
import { getProserDir } from "./config.js";
import { readTextIfExists, withDocLock, writeFileAtomic } from "./fs.js";

const execFileAsync = promisify(execFile);
const MAX_ACTIVE_CHECKS = 15;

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
    if (mutation.kind === "add_hypothesis") {
      const { entry } = mutation;
      const axis = normalize(entry.axis);
      const low = normalize(entry.lowPoleRejected);
      const high = normalize(entry.highPoleRejected);
      if (!entry.id.trim() || !axis || !entry.targetSweetSpot.trim() || (!low && !high)) continue;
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
            normalize(rejected) === normalize(entry[opposite])) break;
        recordEvidence({ ...entry, [pole]: rejected, targetSweetSpot });
        break;
      }
      case "flag_conflict": {
        const reason = mutation.reason.trim();
        const conflicts = entry.conflicts ?? [];
        if (reason && !conflicts.some((conflict) => normalize(conflict) === normalize(reason))) {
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
