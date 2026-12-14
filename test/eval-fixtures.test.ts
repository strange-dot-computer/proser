import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assignEvalSplit,
  computeQuoteHash,
  consolidateCorpusAssets,
  loadCalibrationPairs,
  loadEvalFixtures,
  loadSlopPatterns,
} from "../src/eval/fixtures.js";
import type { CorpusRepo, ExtractedRecord } from "../src/eval/types.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "proser-eval-fixtures-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function makeRecord(overrides: Partial<ExtractedRecord> & { id: string }): ExtractedRecord {
  return {
    repo: "verdict",
    docPath: "docs/start-here.md",
    surface: "guide",
    rejectedExcerpt: "Our platform leverages an attestation envelope to orchestrate workflows.",
    userCritiqueVerbatim: "Drop the cold-open jargon and explain what it sits in front of.",
    acceptedExcerpt: "Aegis sits in front of your agent tool calls and checks each action against a policy.",
    failureTags: ["cold-open-jargon"],
    generalizability: "durable_taste",
    tensionAxis: "jargon-heavy <-> plain-spoken",
    ...overrides,
  };
}

function findDocsForSplit(repo: string, targetSplit: "dev" | "holdout", count: number): string[] {
  const docs: string[] = [];
  for (let i = 1; docs.length < count && i < 200; i++) {
    const candidate = `docs/doc-${i}.md`;
    if (assignEvalSplit(repo, candidate) === targetSplit) {
      docs.push(candidate);
    }
  }
  return docs;
}

describe("consolidateCorpusAssets", () => {
  it("deduplicates overlapping Paseo/native records by (repo, docPath, quoteHash) and prevents holdout leakage into dev assets", async () => {
    const [devVerdictDoc] = findDocsForSplit("verdict", "dev", 1);
    const [holdoutVerdictDoc] = findDocsForSplit("verdict", "holdout", 1);

    const records: ExtractedRecord[] = [
      // Duplicate pair across Paseo + native Codex logs (different IDs, leading ./, CRLF whitespace)
      makeRecord({
        id: "paseo-1",
        repo: "verdict",
        docPath: `./${devVerdictDoc}`,
        rejectedExcerpt: "  In today's landscape, tools require governance.\r\n",
        acceptedExcerpt: "Governance keeps agent tool calls bounded.",
        failureTags: ["essay-preamble", "cold-open-jargon"],
      }),
      makeRecord({
        id: "codex-1",
        repo: "verdict",
        docPath: devVerdictDoc,
        rejectedExcerpt: "In today's landscape, tools require governance.",
        acceptedExcerpt: "Governance keeps agent tool calls bounded.",
        failureTags: ["essay-preamble"],
      }),
      // Two more distinct dev records so "essay-preamble" hits >= 3 in dev
      makeRecord({
        id: "dev-2",
        repo: "verdict",
        docPath: devVerdictDoc,
        rejectedExcerpt: "In this guide we will cover three things.",
        acceptedExcerpt: "Install the CLI and run your first check.",
        failureTags: ["essay-preamble"],
      }),
      makeRecord({
        id: "dev-3",
        repo: "verdict",
        docPath: devVerdictDoc,
        rejectedExcerpt: "Modern teams increasingly struggle with tool safety.",
        acceptedExcerpt: "Set a default-deny policy in five lines of YAML.",
        failureTags: ["essay-preamble"],
      }),
      // Holdout records (PuddleDB + held-out verdict) with a tag that appears 4 times ONLY in holdout
      ...([1, 2, 3] as const).map((n) =>
        makeRecord({
          id: `puddle-${n}`,
          repo: "PuddleDB",
          docPath: "docs/index.md",
          surface: "landing",
          rejectedExcerpt: `PuddleDB rejected excerpt ${n} with holdout-only marker.`,
          acceptedExcerpt: `PuddleDB SECRET_HOLDOUT_EXEMPLAR_${n} approved passage.`,
          failureTags: ["holdout-only-tag"],
        }),
      ),
      makeRecord({
        id: "verdict-holdout-1",
        repo: "verdict",
        docPath: holdoutVerdictDoc,
        surface: "guide",
        rejectedExcerpt: "Held-out verdict rejected text.",
        acceptedExcerpt: "VERDICT_HOLDOUT_EXEMPLAR approved passage.",
        failureTags: ["holdout-only-tag"],
      }),
    ];

    const outputDir = path.join(tempDir, "corpus-out");
    const result = await consolidateCorpusAssets({
      repoRoot: tempDir,
      outputDir,
      records,
      holdoutRepos: ["PuddleDB"],
    });

    // 8 input records, 1 duplicate removed -> 7 unique pairs
    expect(result.deduplicatedCount).toBe(1);
    expect(result.pairs).toHaveLength(7);

    // The configured holdout repo and the hash-assigned holdout document stay in holdout
    const puddlePairs = result.pairs.filter((p) => p.repo === "PuddleDB");
    expect(puddlePairs).toHaveLength(3);
    expect(puddlePairs.every((p) => p.split === "holdout")).toBe(true);
    expect(result.pairs.find((p) => p.id === "verdict-holdout-1")?.split).toBe("holdout");

    // slop-patterns.json must only reflect dev records (>= 3 occurrences)
    const slopBank = await loadSlopPatterns(result.slopPatternsPath);
    expect(slopBank.sourceSplit).toBe("dev");
    expect(slopBank.patterns.map((p) => p.tag)).toEqual(["essay-preamble"]);
    expect(slopBank.patterns[0]?.count).toBe(3);

    // exemplars must never contain holdout approved passages or holdout-only surfaces
    expect(result.exemplarPaths.some((p) => p.endsWith("landing.md"))).toBe(false);
    for (const exemplarPath of result.exemplarPaths) {
      const text = await readFile(exemplarPath, "utf8");
      expect(text).not.toContain("SECRET_HOLDOUT_EXEMPLAR");
      expect(text).not.toContain("VERDICT_HOLDOUT_EXEMPLAR");
    }

    // Holdout fixture's goldenExemplar must not leak holdout accepted excerpts
    const fixtures = await loadEvalFixtures(path.join(outputDir, "fixtures"));
    const puddleFixture = fixtures.find((f) => f.repo === "PuddleDB");
    expect(puddleFixture).toBeDefined();
    expect(puddleFixture?.split).toBe("holdout");
    expect(puddleFixture?.goldenExemplar).not.toContain("SECRET_HOLDOUT_EXEMPLAR");
  });

  it("produces Tier S assets (>= 20 pairs, >= 4 fixtures across >= 2 repos) and preserves splits on Tier M re-run", async () => {
    const devVerdictDocs = findDocsForSplit("verdict", "dev", 2);
    const devProtoripDocs = findDocsForSplit("Protorip", "dev", 2);
    const holdoutProtoripDocs = findDocsForSplit("Protorip", "holdout", 1);

    const tierSRecords: ExtractedRecord[] = [];
    const docSpecs: Array<{ repo: CorpusRepo; docPath: string; surface: string; count: number }> = [
      { repo: "verdict", docPath: devVerdictDocs[0], surface: "guide", count: 6 },
      { repo: "verdict", docPath: devVerdictDocs[1], surface: "quickstart", count: 5 },
      { repo: "Protorip", docPath: devProtoripDocs[0], surface: "guide", count: 5 },
      { repo: "Protorip", docPath: holdoutProtoripDocs[0], surface: "readme", count: 4 },
      { repo: "PuddleDB", docPath: "docs/index.md", surface: "landing", count: 4 },
    ];

    let seq = 1;
    for (const spec of docSpecs) {
      for (let i = 0; i < spec.count; i++) {
        tierSRecords.push(
          makeRecord({
            id: `tier-s-${seq}`,
            repo: spec.repo,
            docPath: spec.docPath,
            surface: spec.surface,
            rejectedExcerpt: `Rejected ${spec.repo} ${spec.docPath} passage ${i + 1}.`,
            acceptedExcerpt: `Accepted ${spec.repo} ${spec.docPath} passage ${i + 1}.`,
            failureTags: i % 2 === 0 ? ["cold-open-jargon", "false-binary"] : ["formal-logic-verb"],
          }),
        );
        seq++;
      }
    }

    const outputDir = path.join(tempDir, "tier-run");
    const tierS = await consolidateCorpusAssets({
      repoRoot: tempDir,
      outputDir,
      records: tierSRecords,
      holdoutRepos: ["PuddleDB"],
      // Explicitly pin one verdict doc to holdout to verify split preservation on re-run
      splitOverrides: {
        [`verdict::${devVerdictDocs[1]}`]: "holdout",
      },
    });

    expect(tierS.pairs.length).toBeGreaterThanOrEqual(20);
    expect(tierS.fixtures.length).toBeGreaterThanOrEqual(4);
    expect(new Set(tierS.fixtures.map((f) => f.repo)).size).toBeGreaterThanOrEqual(2);

    const pinnedBefore = tierS.pairs.find((p) => p.docPath === devVerdictDocs[1]);
    expect(pinnedBefore?.split).toBe("holdout");

    // Re-run with Tier M batch (contains overlapping Tier S record + new records, without repeating splitOverrides)
    const tierMRecords: ExtractedRecord[] = [
      tierSRecords[0],
      makeRecord({
        id: "tier-m-1",
        repo: "verdict",
        docPath: devVerdictDocs[1],
        surface: "quickstart",
        rejectedExcerpt: "New Tier M rejected excerpt on previously pinned doc.",
        acceptedExcerpt: "New Tier M accepted excerpt on previously pinned doc.",
        failureTags: ["enumerative-lead-in"],
      }),
      makeRecord({
        id: "tier-m-2",
        repo: "Protorip",
        docPath: devProtoripDocs[1],
        surface: "guide",
        rejectedExcerpt: "New Tier M rejected excerpt on second Protorip doc.",
        acceptedExcerpt: "New Tier M accepted excerpt on second Protorip doc.",
        failureTags: ["cold-open-jargon"],
      }),
    ];

    const tierM = await consolidateCorpusAssets({
      repoRoot: tempDir,
      outputDir,
      records: tierMRecords,
    });

    // Previous 24 pairs preserved + 2 new Tier M pairs added (1 overlap deduped)
    expect(tierM.pairs).toHaveLength(tierS.pairs.length + 2);
    expect(tierM.addedCount).toBe(2);

    // Pinned split assignment must be preserved for both old and new records on that (repo, docPath)
    const pinnedAfter = tierM.pairs.filter(
      (p) => p.repo === "verdict" && p.docPath === devVerdictDocs[1],
    );
    expect(pinnedAfter).toHaveLength(6);
    expect(pinnedAfter.every((p) => p.split === "holdout")).toBe(true);

    // Output files pass strict loaders cleanly
    const loadedPairs = await loadCalibrationPairs(tierM.calibrationPairsPath);
    const loadedFixtures = await loadEvalFixtures(path.join(outputDir, "fixtures"));
    expect(loadedPairs).toHaveLength(tierM.pairs.length);
    expect(loadedFixtures.length).toBe(6);
  });

  it("rejects splitOverrides that assign a configured holdout repo to dev", async () => {
    await expect(
      consolidateCorpusAssets({
        repoRoot: tempDir,
        outputDir: path.join(tempDir, "leak"),
        records: [makeRecord({ id: "p1", repo: "NewRepo", docPath: "docs/index.md" })],
        holdoutRepos: ["NewRepo"],
        splitOverrides: { "NewRepo::docs/index.md": "dev" },
      }),
    ).rejects.toThrow(/NewRepo.*holdout/i);
  });
});

describe("loadCalibrationPairs and loadEvalFixtures validation", () => {
  it("rejects a configured holdout repo in dev, cross-split document leakage, and Track B fixtures missing critiqueTurns", async () => {
    const pairsPath = path.join(tempDir, "bad-pairs.json");
    const quoteHash = computeQuoteHash("old", "new");

    // 1. A configured holdout repo is marked as dev
    await writeFile(
      pairsPath,
      JSON.stringify({
        version: 1,
        generatedAt: new Date().toISOString(),
        counts: { total: 1, dev: 1, holdout: 0, byRepo: { NewRepo: 1 } },
        pairs: [
          {
            id: "p1",
            repo: "NewRepo",
            docPath: "docs/index.md",
            surface: "landing",
            split: "dev",
            quoteHash,
            rejectedExcerpt: "old",
            acceptedExcerpt: "new",
            userCritiqueVerbatim: "fix it",
            failureTags: ["cold-open-jargon"],
            generalizability: "durable_taste",
          },
        ],
      }),
    );
    expect(await loadCalibrationPairs(pairsPath)).toMatchObject([{ repo: "NewRepo", split: "dev" }]);
    await expect(loadCalibrationPairs(pairsPath, { holdoutRepos: ["NewRepo"] })).rejects.toThrow(/NewRepo.*holdout/i);

    // 2. Same (repo, docPath) in both dev and holdout
    await writeFile(
      pairsPath,
      JSON.stringify([
        {
          id: "v1",
          repo: "verdict",
          docPath: "docs/shared.md",
          surface: "guide",
          split: "dev",
          quoteHash: computeQuoteHash("old 1", "new 1"),
          rejectedExcerpt: "old 1",
          acceptedExcerpt: "new 1",
          userCritiqueVerbatim: "fix 1",
          failureTags: ["cold-open-jargon"],
          generalizability: "durable_taste",
        },
        {
          id: "v2",
          repo: "verdict",
          docPath: "docs/shared.md",
          surface: "guide",
          split: "holdout",
          quoteHash: computeQuoteHash("old 2", "new 2"),
          rejectedExcerpt: "old 2",
          acceptedExcerpt: "new 2",
          userCritiqueVerbatim: "fix 2",
          failureTags: ["false-binary"],
          generalizability: "durable_taste",
        },
      ]),
    );
    await expect(loadCalibrationPairs(pairsPath)).rejects.toThrow(/split leakage/i);

    // 3. Fixture declaring Track B without trackB config
    const fixturesDir = path.join(tempDir, "bad-fixtures");
    await mkdir(path.join(fixturesDir, "broken"), { recursive: true });
    await writeFile(
      path.join(fixturesDir, "broken", "fixture.json"),
      JSON.stringify({
        version: 1,
        id: "broken",
        title: "Broken fixture",
        repo: "verdict",
        docPath: "docs/broken.md",
        surface: "guide",
        split: "dev",
        tracks: ["A", "B"],
        audience: "Engineers",
        goal: "Explain setup",
        facts: ["Uses CLI"],
        peerDocs: [],
        goldenExemplar: "Keep prose direct.",
        dynamicCriteria: [
          {
            id: "clarity",
            name: "Clarity",
            description: "Clear opening",
            weight: 1,
            passSignal: "Plain opening",
            failSignal: "Jargon opening",
          },
        ],
        deterministicChecks: { forbidEmDash: true },
        trackA: {
          prompt: "Write setup guide.",
          lockedInvariants: ["No em dashes."],
        },
      }),
    );
    await expect(loadEvalFixtures(fixturesDir)).rejects.toThrow(/trackB/i);
  });
});

describe("checked-in starter replay fixtures (evals/fixtures/)", () => {
  it("loads all 6 sanitized starter fixtures with valid Track A/B coverage, dynamic criteria, and clean Dev/Holdout stratification", async () => {
    const fixturesDir = path.join(REPO_ROOT, "evals", "fixtures");
    const fixtures = await loadEvalFixtures(fixturesDir);

    expect(fixtures).toHaveLength(6);
    expect(fixtures.map((f) => f.id).sort()).toEqual([
      "integration",
      "policies",
      "puddledb-landing",
      "quickstart",
      "readme",
      "start-here",
    ]);

    const devFixtures = await loadEvalFixtures(fixturesDir, { split: "dev" });
    const holdoutFixtures = await loadEvalFixtures(fixturesDir, { split: "holdout" });
    expect(devFixtures.length).toBeGreaterThanOrEqual(3);
    expect(holdoutFixtures.length).toBeGreaterThanOrEqual(2);

    // PuddleDB holdout fixture must be in holdout
    const puddle = fixtures.find((f) => f.id === "puddledb-landing");
    expect(puddle?.repo).toBe("PuddleDB");
    expect(puddle?.split).toBe("holdout");

    // All 6 fixtures support both Track A and Track B with rich dynamic criteria and no Unicode em dashes
    for (const fixture of fixtures) {
      expect(fixture.tracks).toEqual(["A", "B"]);
      expect(fixture.dynamicCriteria.length).toBeGreaterThanOrEqual(3);
      expect(fixture.trackA.lockedInvariants.length).toBeGreaterThanOrEqual(2);
      expect(fixture.trackB?.critiqueTurns.length).toBeGreaterThanOrEqual(2);
      expect(fixture.goldenExemplar.trim().length).toBeGreaterThan(80);
      expect(JSON.stringify(fixture)).not.toContain("\u2014");
    }

    // Verify all 5 core failure modes are exercised across Track B critique turns
    const allFailureTags = new Set(
      fixtures.flatMap((f) => f.trackB?.critiqueTurns.flatMap((t) => t.targetFailureTags) ?? []),
    );
    expect(allFailureTags.has("cold-open-jargon")).toBe(true);
    expect(allFailureTags.has("false-binary")).toBe(true);
    expect(allFailureTags.has("enumerative-lead-in")).toBe(true);
    expect(allFailureTags.has("formal-logic-verb")).toBe(true);
    expect(allFailureTags.has("essay-vs-docs-register")).toBe(true);
  });
});
