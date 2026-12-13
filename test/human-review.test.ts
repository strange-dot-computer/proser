import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { initWorkspace } from "../src/workspace/config.js";
import {
  applyHumanReviewDecision,
  findLatestComparableRun,
  listPendingHumanReviews,
  markHumanReviewIngested,
} from "../src/workspace/human-review.js";

it("applies the blind pick safely and ingests its decision once", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-human-review-"));
  try {
    const { config } = await initWorkspace(repoRoot, { targetDoc: "README.md" });
    const runDir = ".proser/runs/readme/2026-12-14-run";
    const ranked = [1, 2].map((rank) => ({
      rank, file: `candidate-${rank}.md`, model: "model", source: "writer", average: 4, angle: null,
    }));
    await mkdir(path.join(repoRoot, runDir), { recursive: true });
    await writeFile(path.join(repoRoot, runDir, "review.json"), JSON.stringify({
      target: "README.md", section: null, ranked, appliedCandidate: 1,
    }));
    await writeFile(path.join(repoRoot, runDir, ranked[0].file), "# First draft\n");
    await writeFile(path.join(repoRoot, runDir, ranked[1].file), "# Second draft\n");
    const target = path.join(repoRoot, "README.md");
    await writeFile(target, "# New manual edit\n");
    const decision = {
      repoRoot, config, runDir, winner: "A" as const,
      blindMapping: { A: ranked[1], B: ranked[0] },
      apply: true, feedback: "Keep the second draft's opening.\nThe first buries the payoff.",
    };
    expect((await findLatestComparableRun(repoRoot))?.runDir).toBe(runDir);
    await expect(applyHumanReviewDecision(decision)).rejects.toThrow("changed since this run");
    expect(await readFile(target, "utf8")).toBe("# New manual edit\n");
    await writeFile(target, "# First draft\n");
    const record = await applyHumanReviewDecision(decision);
    expect(record).toMatchObject({ winner: "A", winningCandidateRank: 2, appliedToDoc: true, agreedWithJudge: false });
    expect(await readFile(target, "utf8")).toBe("# Second draft\n");
    expect(await listPendingHumanReviews(repoRoot)).toEqual([record]);
    await expect(markHumanReviewIngested(repoRoot, runDir, async () => { throw new Error("Coach unavailable"); }))
      .rejects.toThrow("Coach unavailable");
    expect(await listPendingHumanReviews(repoRoot)).toEqual([record]);
    const ingest = vi.fn(async () => {});
    await Promise.all([markHumanReviewIngested(repoRoot, runDir, ingest), markHumanReviewIngested(repoRoot, runDir, ingest)]);
    expect(ingest).toHaveBeenCalledExactlyOnceWith(record);
    expect(await listPendingHumanReviews(repoRoot)).toEqual([]);
    expect(await applyHumanReviewDecision(decision)).toMatchObject({ ingestedAt: expect.any(String) });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});
