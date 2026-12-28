import { lstat, open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { ProserConfig } from "../types.js";
import { normalizeGuidePaths, resolveGuidePath, slugifyDoc } from "./config.js";
import { getProserStateDir, readTextIfExists } from "./fs.js";

const GLOBAL_WRITER_GUIDES = ["PRODUCT.md", "TASTE.md", "WRITER.md"] as const;
const AUDIT_GUIDES = [...GLOBAL_WRITER_GUIDES, "REVIEW.md", "EDITORIAL.md"] as const;
export const EDITORIAL_GUIDE_PATH = /^(?:(?:PRODUCT|TASTE|WRITER|REVIEW|EDITORIAL|PLANS)\.md|surfaces\/[a-zA-Z0-9][a-zA-Z0-9_.-]*\.md)(?![\s\S])/;
const SURFACE_GUIDE_PATH = /^surfaces\/[a-zA-Z0-9][a-zA-Z0-9_.-]*\.md$/;
const WRITER_BUDGET = 1500;
const ORIENTATION_BUDGET = 450;
const LOG_LINES = 100;
const LOG_BYTES = 256 * 1024;

export interface GuideHygieneFinding {
  code:
    | "writer-guide-budget"
    | "orientation-checklist-accretion"
    | "prohibitions-in-writer-guide"
    | "cross-guide-slogan-duplication"
    | "surface-qualifier-in-global-guide"
    | "broken-config-paths"
    | "repeated-lint-false-positives"
    | "repeated-judge-overrides";
  severity: "warning" | "advisory";
  files: string[];
  message: string;
}

export interface GuideHygieneMetrics {
  guideWords: Record<string, number>;
  writerGuideWords: number;
  recentLintDrops: number;
  recentJudgeOverrides: number;
}

type GuideTexts = Readonly<Record<string, string>>;

function isOrientationGuide(file: string): boolean {
  return file === "TASTE.md" || SURFACE_GUIDE_PATH.test(file);
}

export async function readWorkspaceEditorialGuides(repoRoot: string): Promise<Record<string, string>> {
  const root = path.join(repoRoot, ".proser");
  if (!(await lstat(root).catch(() => undefined))?.isDirectory()) return {};
  const surfaceDir = path.join(root, "surfaces");
  const entries = (await lstat(surfaceDir).catch(() => undefined))?.isDirectory()
    ? await readdir(surfaceDir, { withFileTypes: true }).catch(() => [])
    : [];
  const files = [
    ...AUDIT_GUIDES,
    ...entries.filter(entry => entry.isFile()).map(entry => `surfaces/${entry.name}`).filter(file => SURFACE_GUIDE_PATH.test(file)).sort(),
  ];
  const guides: Record<string, string> = {};
  for (const file of files) {
    const absolute = path.join(root, file);
    if (!(await lstat(absolute).catch(() => undefined))?.isFile()) continue;
    const text = await readTextIfExists(absolute).catch(() => null);
    if (text !== null) guides[file] = text;
  }
  return guides;
}

function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? [];
}

function proseLines(content: string): string[] {
  return content
    .replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?=\r?\n|$)/, "")
    .replace(/^( {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\2[`~]*[ \t]*$/gm, "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => !/^#{1,6}\s|^\[[^\]]+\]:|^[-=_]{3,}$/.test(line));
}

function findLocalFindings(file: string, content: string, wordCount: number): GuideHygieneFinding[] {
  const findings: GuideHygieneFinding[] = [];
  const warn = (code: GuideHygieneFinding["code"], message: string) =>
    findings.push({ code, severity: "warning", files: [file], message: `${file} ${message}` });
  const lines = proseLines(content).filter(Boolean);
  const boldLead = /^[-+*]\s+\*\*[^*]+(?::\*\*|\*\*:)[ \t]*/;
  const directive = /^(?:never|do not|don['’]t|avoid|ban|must not)\b/i;
  const orientation = isOrientationGuide(file);
  if (orientation && wordCount > ORIENTATION_BUDGET) {
    findings.push({ code: "writer-guide-budget", severity: "advisory", files: [file], message: `${file} is ${wordCount} words (soft reference ~${ORIENTATION_BUDGET} words; advisory only, keep clear voice and examples rather than over-compressing).` });
  }
  const checklist = lines.filter(line => boldLead.test(line)).length;
  if (orientation && checklist >= 4 && checklist * 2 >= lines.length) {
    warn("orientation-checklist-accretion", `reads like a checklist (${checklist} of ${lines.length} content lines). Weave priorities into orientation prose.`);
  }
  const instructions = lines.map(line => line.replace(boldLead, "").replace(/^(?:[-+*]|\d+[.)])\s+/, ""));
  const prohibitions = instructions.flatMap(line => line.split(/(?<=[.!?])\s+/)).filter(line => directive.test(line.replace(/^[*_]+/, ""))).length;
  if ((orientation || file === "WRITER.md") && prohibitions >= 4) {
    warn("prohibitions-in-writer-guide", `contains ${prohibitions} prohibitions. Move review checks to REVIEW.md.`);
  }
  if ((file === "TASTE.md" || file === "WRITER.md") &&
      instructions.some(line => /(?:^|[.!?]\s+)(?:in|on|for)\s+(?:(?:the|a)\s+)?(?:quickstarts?|readmes?|blog(?: posts?)?|architecture (?:pages?|docs?)|tutorials?|landing pages?|release notes?)\b/i.test(line))) {
    warn("surface-qualifier-in-global-guide", "contains a surface-qualified rule. Move it to the matching surface guide.");
  }
  return findings;
}

function phraseSegments(text: string): string[][] {
  return proseLines(text)
    .join("\n")
    .replace(/\n{2,}/g, ".\n")
    .replace(/!?\[[^\]\n]*\]\([^\n]*?\)|<https?:\/\/[^>]+>|https?:\/\/[^\s]+/g, ".")
    .replace(/\n(?=[-*+]\s)/g, ".\n")
    .split(/[.!?]+/)
    .map(words)
    .filter(segment => segment.length >= 7);
}

function duplicationFindings(guides: GuideTexts, changedFile?: string): GuideHygieneFinding[] {
  const findings: GuideHygieneFinding[] = [];
  const peersByPhrase = new Map<string, Set<string>>();
  for (const file of GLOBAL_WRITER_GUIDES) {
    const reported = new Set<string>();
    for (const segment of phraseSegments(guides[file] ?? "")) {
      for (let offset = 0; offset <= segment.length - 7; offset++) {
        const phrase = segment.slice(offset, offset + 7).join(" ");
        const peers = peersByPhrase.get(phrase) ?? new Set<string>();
        for (const peer of peers) {
          if (peer === file || reported.has(peer) || (changedFile && changedFile !== peer && changedFile !== file)) continue;
          findings.push({
            code: "cross-guide-slogan-duplication",
            severity: "warning",
            files: [peer, file],
            message: `${peer} and ${file} repeat “${phrase}”. Keep the guidance in the guide that owns it.`,
          });
          reported.add(peer);
        }
        peers.add(file);
        peersByPhrase.set(phrase, peers);
      }
    }
  }
  return findings;
}

function measureGuides(guides: GuideTexts): Pick<GuideHygieneMetrics, "guideWords" | "writerGuideWords"> {
  const guideWords = Object.fromEntries(Object.entries(guides).map(([file, text]) => [file, words(text).length]));
  const largestSurface = Math.max(0, ...Object.keys(guideWords).filter(file => SURFACE_GUIDE_PATH.test(file)).map(file => guideWords[file]));
  const writerGuideWords = GLOBAL_WRITER_GUIDES.reduce((total, file) => total + (guideWords[file] ?? 0), largestSurface);
  return { guideWords, writerGuideWords };
}

function writerBudgetFinding(writerGuideWords: number): GuideHygieneFinding {
  return {
    code: "writer-guide-budget",
    severity: "advisory",
    files: [],
    message: `Writer guides total ${writerGuideWords} words including the largest surface guide (soft reference ~${WRITER_BUDGET.toLocaleString("en-US")} words; advisory only, trim duplication or misplaced checks rather than compressing clear prose).`,
  };
}

export function checkGuideWriteHygiene(relativeFile: string, content: string, peerGuides: GuideTexts = {}): string[] {
  const guides = { ...peerGuides, [relativeFile]: content };
  const { guideWords, writerGuideWords } = measureGuides(guides);
  const findings = findLocalFindings(relativeFile, content, guideWords[relativeFile]);
  if (writerGuideWords > WRITER_BUDGET &&
      (GLOBAL_WRITER_GUIDES.some(file => file === relativeFile) || SURFACE_GUIDE_PATH.test(relativeFile)) &&
      writerGuideWords > measureGuides(peerGuides).writerGuideWords) {
    findings.push(writerBudgetFinding(writerGuideWords));
  }
  return [...findings, ...duplicationFindings(guides, relativeFile)].filter(finding => finding.severity === "warning").map(finding => finding.message);
}

export interface GuideFriction {
  drops: Array<{ quote: string; reason: string }>;
  overrides: Array<{ doc: string; reason: string }>;
}

export async function resolveGuideEvidenceFile(
  repoRoot: string,
  name: "coach-log.jsonl" | "shadow-rubric.md",
): Promise<string | undefined> {
  const stateDir = getProserStateDir(repoRoot);
  for (const directory of [path.dirname(stateDir), stateDir]) {
    if (!(await lstat(directory).catch(() => undefined))?.isDirectory()) return;
  }
  const file = path.join(stateDir, name);
  if ((await lstat(file).catch(() => undefined))?.isFile()) return file;
}

export async function readRecentGuideFriction(repoRoot: string): Promise<GuideFriction> {
  const friction: GuideFriction = { drops: [], overrides: [] };
  const file = await resolveGuideEvidenceFile(repoRoot, "coach-log.jsonl");
  if (!file) return friction;
  const handle = await open(file, "r").catch(() => undefined);
  if (!handle) return friction;
  let lines: string[];
  try {
    const { size } = await handle.stat();
    const offset = Math.max(0, size - LOG_BYTES);
    const readStart = Math.max(0, offset - 1);
    const buffer = Buffer.alloc(size - readStart);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readStart);
    const dropPartialLine = offset > 0 && buffer[0] !== 0x0a;
    lines = buffer.toString("utf8", offset - readStart, bytesRead).trimEnd()
      .split("\n").slice(dropPartialLine ? 1 : 0).slice(-LOG_LINES);
  } finally {
    await handle.close();
  }
  for (const line of lines) {
    let record: { trigger?: unknown; postLint?: { dropped?: unknown }; reason?: unknown; doc?: unknown } | null;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (Array.isArray(record?.postLint?.dropped)) {
      for (const drop of record.postLint.dropped) {
        if (typeof drop?.quote === "string" && drop.quote.trim()) {
          friction.drops.push({ quote: drop.quote, reason: typeof drop.reason === "string" ? drop.reason : "" });
        }
      }
    }
    if (record?.trigger === "candidate_selection") {
      friction.overrides.push({
        doc: typeof record.doc === "string" ? record.doc : "",
        reason: typeof record.reason === "string" ? record.reason : "",
      });
    }
  }
  return friction;
}

async function findBrokenConfigPaths(repoRoot: string, config: ProserConfig): Promise<string[]> {
  const paths = Object.entries(config.docs).flatMap(([key, doc]) => {
    const target = { key: `docs.${key}.target`, file: doc.target, absolute: path.resolve(repoRoot, doc.target), optional: false };
    if (!doc.plan) return [target];
    const absolute = path.resolve(repoRoot, doc.plan);
    const optional = [key, slugifyDoc(doc.target)].some(slug =>
      absolute === path.resolve(repoRoot, ".proser", "plans", `${slug}.plan.md`),
    );
    return [target, { key: `docs.${key}.plan`, file: doc.plan, absolute, optional }];
  });
  const { surfaces, ...guides } = config.guides ?? {};
  const explicitGuides = [...Object.entries(guides), ...Object.entries(surfaces ?? {}).map(([surface, value]) => [`surfaces.${surface}`, value] as const)];
  for (const [key, value] of explicitGuides) {
    for (const file of normalizeGuidePaths(value)) {
      paths.push({ key: `guides.${key}`, file, absolute: resolveGuidePath(repoRoot, file), optional: false });
    }
  }
  const broken = await Promise.all(paths.map(async ({ key, file, absolute, optional }) => {
    const label = `${key} (${file})`;
    try {
      return (await stat(absolute)).isFile() ? null : label;
    } catch (error) {
      return optional && (error as NodeJS.ErrnoException).code === "ENOENT" ? null : label;
    }
  }));
  return broken.filter(label => label !== null);
}

export async function analyzeWorkspaceHygiene(
  repoRoot: string,
  config: ProserConfig,
): Promise<{ findings: GuideHygieneFinding[]; metrics: GuideHygieneMetrics }> {
  const [guides, friction] = await Promise.all([readWorkspaceEditorialGuides(repoRoot), readRecentGuideFriction(repoRoot)]);
  const sizes = measureGuides(guides);
  const metrics = {
    ...sizes,
    recentLintDrops: friction.drops.length,
    recentJudgeOverrides: friction.overrides.length,
  };
  const findings = Object.entries(guides).flatMap(([file, content]) => findLocalFindings(file, content, sizes.guideWords[file]));
  if (sizes.writerGuideWords > WRITER_BUDGET) findings.push(writerBudgetFinding(sizes.writerGuideWords));
  findings.push(...duplicationFindings(guides));

  const broken = await findBrokenConfigPaths(repoRoot, config);
  if (broken.length) findings.push({
    code: "broken-config-paths", severity: "warning", files: [".proser/config.json"],
    message: `Configured paths must point to existing files: ${broken.join(", ")}.`,
  });

  const hasRepeat = (values: string[]) => {
    const keys = values.map(value => words(value).join(" ")).filter(Boolean);
    return new Set(keys).size < keys.length;
  };
  if (friction.drops.length >= 3 || hasRepeat(friction.drops.map(drop => drop.quote)) ||
      hasRepeat(friction.drops.map(drop => drop.reason))) findings.push({
    code: "repeated-lint-false-positives", severity: "warning", files: [],
    message: `Recent lint moderation dropped ${friction.drops.length} findings. Review the recurring checks and their scope.`,
  });
  if (friction.overrides.length >= 2) findings.push({
    code: "repeated-judge-overrides", severity: "warning", files: [],
    message: `The author overrode ${friction.overrides.length} recent draft selections. Check whether the guides reflect the author's priorities.`,
  });
  return { findings, metrics };
}
