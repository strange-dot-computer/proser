import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { initWorkspace } from "../src/workspace/config.js";
import {
  saveHumanReviewRound,
  skipHumanReviewFollowUp,
  describeReviewRound,
  followUpCandidates,
  pendingReviewRounds,
  findLatestComparableRun,
  listPendingHumanReviews,
  loadHumanReview,
  markHumanReviewIngested,
  resolveCompareTarget,
} from "../src/workspace/human-review.js";

it("records two blind rounds without writing the draft and ingests each round once", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-human-review-"));
  try {
    await initWorkspace(repoRoot, { targetDoc: "README.md" });
    expect(await readFile(path.join(repoRoot, ".proser/state/.gitignore"), "utf8")).toBe("*\n");
    const runDir = ".proser/state/runs/readme/2026-12-14-run";
    const ranked = [1, 2, 3].map((rank) => ({
      rank, file: `candidate-${rank}.md`, model: "model", source: "writer", average: 4, angle: null,
    }));
    await mkdir(path.join(repoRoot, runDir), { recursive: true });
    await writeFile(path.join(repoRoot, runDir, "review.json"), JSON.stringify({
      target: "README.md", section: null, ranked, appliedCandidate: 1,
    }));
    await writeFile(path.join(repoRoot, runDir, ranked[0].file), "# First draft\n");
    await writeFile(path.join(repoRoot, runDir, ranked[1].file), "# Second draft\n");
    await writeFile(path.join(repoRoot, runDir, ranked[2].file), "# Third draft\n");
    const target = path.join(repoRoot, "README.md");
    await writeFile(target, "# New manual edit\n");
    const annotation = { id: "note", option: "A" as const, startLine: 1, endLine: 1, quote: "", note: "This is direct." };
    const run = (await findLatestComparableRun(repoRoot))!;
    const record = await saveHumanReviewRound({
      repoRoot, runDir, winner: "A", blindMapping: { A: ranked[1], B: ranked[0] },
      feedback: "Keep this opening.\nKeep this pacing.", annotations: [annotation],
    });
    expect(record).toMatchObject({ winner: "A", winningCandidateRank: 2, appliedToDoc: false, agreedWithJudge: false });
    expect(record.annotations?.[0].quote).toBe("# Second draft");
    expect(describeReviewRound(record)).toContain("Option A (Candidate 2) lines 1–1");
    expect(followUpCandidates(run, record)?.map(({ rank }) => rank)).toEqual([2, 3]);
    expect(await readFile(target, "utf8")).toBe("# New manual edit\n");
    await expect(markHumanReviewIngested(repoRoot, runDir, async () => { throw new Error("Coach unavailable"); }))
      .rejects.toThrow("Coach unavailable");
    const ingest = vi.fn(async () => {});
    await Promise.all([markHumanReviewIngested(repoRoot, runDir, ingest), markHumanReviewIngested(repoRoot, runDir, ingest)]);
    expect(ingest).toHaveBeenCalledExactlyOnceWith(record);
    expect(await listPendingHumanReviews(repoRoot)).toEqual([]);

    const replay = await saveHumanReviewRound({
      repoRoot, runDir, winner: "tie", blindMapping: { A: ranked[2], B: ranked[1] },
      feedback: "Either works.", annotations: [], followUp: true,
    });
    expect(followUpCandidates(run, replay)).toBeUndefined();
    expect(replay.followUpRounds?.[0]).toMatchObject({ judgeWinnerRank: 2, agreedWithJudge: false });
    expect(pendingReviewRounds(replay).map(({ index }) => index)).toEqual([1]);
    expect((await listPendingHumanReviews(repoRoot))[0]).toEqual(replay);
    await markHumanReviewIngested(repoRoot, runDir);
    expect(await listPendingHumanReviews(repoRoot)).toEqual([]);
    expect(await readFile(target, "utf8")).toBe("# New manual edit\n");
    for (const winner of ["C", "blend", "none"] as const) {
      const legacy = { ...record, winner, appliedToDoc: true, blindMapping: { ...record.blindMapping, C: ranked[2] } };
      await writeFile(path.join(repoRoot, runDir, "human-review.json"), JSON.stringify(legacy));
      expect(await loadHumanReview(repoRoot, runDir)).toMatchObject({ winner, appliedToDoc: true });
    }
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

it("closes a skipped follow-up without reopening ingestion or allowing a stale vote", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-human-review-skip-"));
  try {
    const runDir = ".proser/state/runs/readme/review";
    const ranked = [1, 2, 3].map((rank) => ({
      rank, file: `candidate-${rank}.md`, model: null, source: null, average: null, angle: null,
    }));
    await mkdir(path.join(repoRoot, runDir), { recursive: true });
    await writeFile(path.join(repoRoot, runDir, "review.json"), JSON.stringify({ target: "README.md", ranked }));
    for (const { file, rank } of ranked) await writeFile(path.join(repoRoot, runDir, file), `Draft ${rank}`);
    const vote = { repoRoot, runDir, winner: "A" as const, feedback: "First vote", annotations: [] };
    await saveHumanReviewRound({ ...vote, blindMapping: { A: ranked[0], B: ranked[1] } });
    const ingested = await markHumanReviewIngested(repoRoot, runDir);
    const run = (await findLatestComparableRun(repoRoot))!;
    const skipped = await skipHumanReviewFollowUp(repoRoot, run);
    expect(skipped).toEqual({ ...ingested, followUpSkipped: true });
    expect(await skipHumanReviewFollowUp(repoRoot, run)).toEqual(skipped);
    expect(await listPendingHumanReviews(repoRoot)).toEqual([]);
    await expect(saveHumanReviewRound({
      ...vote, blindMapping: { A: ranked[0], B: ranked[2] }, followUp: true,
    })).rejects.toThrow("comparison round is unavailable");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

it("resolves nested worktree and external paths and saves a review in the owning checkout", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "proser-compare-worktrees-"));
  try {
    const cwd = path.join(root, "main");
    const worktreeRel = ".claude/worktrees/docs-refresh";
    const worktree = path.join(cwd, worktreeRel);
    const external = path.join(root, "external");
    const slug = ".proser/state/runs/readme";
    const older = `${slug}/older`;
    const latest = `${slug}/latest`;
    const ranked = [1, 2].map((rank) => ({
      rank, file: `candidate-${rank}.md`, model: null, source: null, average: null, angle: null,
    }));
    await initWorkspace(worktree, { targetDoc: "README.md" });
    await writeFile(path.join(cwd, "README.md"), "# Main checkout\n");
    await writeFile(path.join(worktree, "README.md"), "# First draft\n");
    for (const [owner, runDir, timestamp] of [
      [worktree, older, "2026-12-12"], [worktree, latest, "2026-12-13"],
      [worktree, ".proser/state/runs/guide/newest", "2026-12-14"], [external, latest, "2026-12-13"],
    ]) {
      const abs = path.join(owner, runDir);
      await mkdir(abs, { recursive: true });
      await writeFile(path.join(abs, "review.json"), JSON.stringify({
        target: "README.md", ranked, timestamp, appliedCandidate: 1,
      }));
      await writeFile(path.join(abs, ranked[0].file), "# First draft\n");
      await writeFile(path.join(abs, ranked[1].file), "# Second draft\n");
    }
    for (const [input, owner, runDir] of [
      [`${worktreeRel}/${older}`, worktree, older],
      [path.join(external, latest), external, latest],
      [`${worktreeRel}/${slug}`, worktree, latest],
      ...["", "/.proser", "/.proser/state/runs"].map((suffix) => [worktreeRel + suffix, worktree, ".proser/state/runs/guide/newest"]),
    ]) {
      expect(await resolveCompareTarget(cwd, input)).toMatchObject({ repoRoot: owner, run: { runDir } });
    }
    await symlink(path.join(external, latest), path.join(worktree, slug, "escape"));
    await expect(resolveCompareTarget(cwd, `${worktreeRel}/${slug}/escape`)).rejects.toThrow(/symbolic links/i);

    const resolved = await resolveCompareTarget(cwd, `${worktreeRel}/${latest}`);
    expect(resolved).not.toBeNull();
    const { repoRoot, run } = resolved!;
    await saveHumanReviewRound({
      repoRoot, runDir: run.runDir, winner: "B", blindMapping: { A: ranked[0], B: ranked[1] },
      feedback: "", annotations: [],
    });
    expect(await readFile(path.join(worktree, latest, "human-review.json"), "utf8")).toContain('"appliedToDoc": false');
    expect(await readFile(path.join(worktree, "README.md"), "utf8")).toBe("# First draft\n");
    expect(await readFile(path.join(cwd, "README.md"), "utf8")).toBe("# Main checkout\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
