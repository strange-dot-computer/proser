import path from "node:path";
import type {
  FactCard,
  ProserState,
  ScanSnapshot,
  VerdictRecord,
} from "../types.js";
import { ensureProserStateDir, getProserStateDir, readTextIfExists, writeFileAtomic } from "./fs.js";

export function getStatePath(repoRoot: string): string {
  return path.join(getProserStateDir(repoRoot), "state.json");
}

export function getScanPath(repoRoot: string, docSlug: string): string {
  return path.join(getProserStateDir(repoRoot), "facts", `${docSlug}.scan.json`);
}

export function getFactsPath(repoRoot: string, docSlug: string): string {
  return path.join(getProserStateDir(repoRoot), "facts", `${docSlug}.facts.json`);
}

export function getVerdictsPath(repoRoot: string, docSlug: string): string {
  return path.join(getProserStateDir(repoRoot), "verdicts", `${docSlug}.json`);
}

export async function loadState(repoRoot: string): Promise<ProserState> {
  const raw = await readTextIfExists(getStatePath(repoRoot));
  if (!raw) {
    return { docs: {} };
  }
  return JSON.parse(raw) as ProserState;
}

export async function saveState(repoRoot: string, state: ProserState): Promise<void> {
  await ensureProserStateDir(repoRoot);
  await writeFileAtomic(getStatePath(repoRoot), `${JSON.stringify(state, null, 2)}\n`);
}

export async function loadScanSnapshot(
  repoRoot: string,
  docSlug: string,
): Promise<ScanSnapshot | null> {
  const raw = await readTextIfExists(getScanPath(repoRoot, docSlug));
  return raw ? (JSON.parse(raw) as ScanSnapshot) : null;
}

export async function saveScanSnapshot(
  repoRoot: string,
  docSlug: string,
  snapshot: ScanSnapshot,
): Promise<void> {
  await ensureProserStateDir(repoRoot);
  await writeFileAtomic(
    getScanPath(repoRoot, docSlug),
    `${JSON.stringify(snapshot, null, 2)}\n`,
  );
}

export async function loadFactCards(
  repoRoot: string,
  docSlug: string,
): Promise<FactCard[]> {
  const raw = await readTextIfExists(getFactsPath(repoRoot, docSlug));
  return raw ? (JSON.parse(raw) as FactCard[]) : [];
}

export async function saveFactCards(
  repoRoot: string,
  docSlug: string,
  facts: FactCard[],
): Promise<void> {
  await ensureProserStateDir(repoRoot);
  await writeFileAtomic(
    getFactsPath(repoRoot, docSlug),
    `${JSON.stringify(facts, null, 2)}\n`,
  );
}

export function createFactCard(question: string, answer: string, provenance: string[], commitSha: string | null): FactCard {
  const id = question.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "fact";
  return { id, question, answer, provenance, commitSha, updatedAt: new Date().toISOString() };
}

export async function upsertFactCard(
  repoRoot: string,
  docSlug: string,
  card: FactCard,
): Promise<FactCard[]> {
  const facts = await loadFactCards(repoRoot, docSlug);
  const idx = facts.findIndex((f) => f.id === card.id);
  if (idx >= 0) {
    facts[idx] = card;
  } else {
    facts.push(card);
  }
  await saveFactCards(repoRoot, docSlug, facts);
  return facts;
}

export async function loadVerdicts(
  repoRoot: string,
  docSlug: string,
): Promise<VerdictRecord | null> {
  const raw = await readTextIfExists(getVerdictsPath(repoRoot, docSlug));
  return raw ? (JSON.parse(raw) as VerdictRecord) : null;
}

export async function saveVerdicts(
  repoRoot: string,
  docSlug: string,
  verdicts: VerdictRecord,
): Promise<void> {
  await ensureProserStateDir(repoRoot);
  await writeFileAtomic(
    getVerdictsPath(repoRoot, docSlug),
    `${JSON.stringify(verdicts, null, 2)}\n`,
  );
}
