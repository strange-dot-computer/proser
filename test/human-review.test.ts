import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { initWorkspace, loadConfig } from "../src/workspace/config.js";
import {
  applyHumanReviewDecision,
  findLatestComparableRun,
  listPendingHumanReviews,
  markHumanReviewIngested,
  resolveCompareTarget,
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

it("resolves nested worktree and external paths and applies a winner in the owning checkout", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "proser-compare-worktrees-"));
  try {
    const cwd = path.join(root, "main");
    const worktreeRel = ".claude/worktrees/docs-refresh";
    const worktree = path.join(cwd, worktreeRel);
    const external = path.join(root, "external");
    const slug = ".proser/runs/readme";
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
      [worktree, ".proser/runs/guide/newest", "2026-12-14"], [external, latest, "2026-12-13"],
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
      ...["", "/.proser", "/.proser/runs"].map((suffix) => [worktreeRel + suffix, worktree, ".proser/runs/guide/newest"]),
    ]) {
      expect(await resolveCompareTarget(cwd, input)).toMatchObject({ repoRoot: owner, run: { runDir } });
    }
    await symlink(path.join(external, latest), path.join(worktree, slug, "escape"));
    await expect(resolveCompareTarget(cwd, `${worktreeRel}/${slug}/escape`)).rejects.toThrow(/symbolic links/i);

    const resolved = await resolveCompareTarget(cwd, `${worktreeRel}/${latest}`);
    expect(resolved).not.toBeNull();
    const { repoRoot, run } = resolved!;
    await applyHumanReviewDecision({
      repoRoot, runDir: run.runDir, config: await loadConfig(repoRoot),
      winner: "B", blindMapping: { A: ranked[0], B: ranked[1] }, apply: true,
    });
    expect(await readFile(path.join(worktree, "README.md"), "utf8")).toBe("# Second draft\n");
    expect(await readFile(path.join(cwd, "README.md"), "utf8")).toBe("# Main checkout\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
