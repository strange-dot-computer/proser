import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as config from "../src/workspace/config.js";
import {
  captureExemplar, formatExemplar, queueExemplars, readPendingExemplars, retrieveExemplars,
  type Exemplar,
} from "../src/workspace/exemplars.js";

const exemplar: Exemplar = {
  id: "shared", title: "Before and after", surface: "guide", source: "human_edit",
  before: "The setup is complex.", after: "Run the installer.",
};

let root: string;
let repo: string;
let globalRoot: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "proser-exemplar-test-"));
  repo = path.join(root, "repo");
  globalRoot = path.join(root, "global");
  await mkdir(repo);
  vi.spyOn(config, "getGlobalProserDirs").mockReturnValue([globalRoot]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("exemplar storage", () => {
  it("captures and retrieves exemplars through a symlinked workspace ancestor", async () => {
    const linkedRoot = path.join(root, "alias");
    await symlink(root, linkedRoot);
    const linkedRepo = path.join(linkedRoot, path.basename(repo));

    await captureExemplar(linkedRepo, exemplar);

    expect(await retrieveExemplars(linkedRepo, exemplar.surface, "setup")).toContain(exemplar.after);
    expect(await readFile(path.join(repo, ".proser/exemplars/guide.md"), "utf8")).toContain(exemplar.after);
  });

  it.each(["parent", "leaf"] as const)("rejects %s symlinks in repo and global exemplar libraries", async kind => {
    const outside = path.join(root, "outside");
    await mkdir(outside);
    const evidence = formatExemplar(exemplar);
    await writeFile(path.join(outside, "guide.md"), evidence);
    for (const [scope, proser] of [["repo", path.join(repo, ".proser")], ["global", globalRoot]] as const) {
      await mkdir(proser, { recursive: true });
      const library = path.join(proser, "exemplars");
      if (kind === "parent") {
        await symlink(outside, library);
      } else {
        await mkdir(library);
        await symlink(path.join(outside, "guide.md"), path.join(library, "guide.md"));
      }
      await expect(captureExemplar(repo, exemplar, scope)).rejects.toThrow("Symbolic links");
    }
    await expect(retrieveExemplars(repo, "guide", "setup")).rejects.toThrow("Symbolic links");
    expect(await readFile(path.join(outside, "guide.md"), "utf8")).toBe(evidence);
  });

  it.each(["parent", "leaf"] as const)("rejects %s symlinks for pending exemplar reads and writes", async kind => {
    const outside = path.join(root, "outside");
    await mkdir(outside);
    const sentinel = path.join(outside, "pending-exemplars.json");
    await writeFile(sentinel, "[]");
    const state = path.join(repo, ".proser/state");
    await mkdir(path.dirname(state));
    if (kind === "parent") {
      await symlink(outside, state);
    } else {
      await mkdir(state);
      await symlink(sentinel, path.join(state, "pending-exemplars.json"));
    }
    await expect(readPendingExemplars(repo)).rejects.toThrow("Symbolic links");
    await expect(queueExemplars(repo, [exemplar])).rejects.toThrow("Symbolic links");
    await expect(captureExemplar(repo, exemplar)).rejects.toThrow("Symbolic links");
    expect(await readFile(sentinel, "utf8")).toBe("[]");
  });

  it("prefers active-surface entries over general duplicates and uses repo precedence within a surface", async () => {
    await captureExemplar(repo, { ...exemplar, id: "global-active", after: "Use the guide workflow." }, "global");
    await captureExemplar(repo, { ...exemplar, id: "global-active", surface: "general", after: "General fallback prose." });
    await captureExemplar(repo, { ...exemplar, after: "Global guide wording." }, "global");
    await captureExemplar(repo, { ...exemplar, after: "Local guide wording." });
    const examples = await retrieveExemplars(repo, "guide", "setup");
    expect(examples).toContain("Use the guide workflow.");
    expect(examples).toContain("Local guide wording.");
    expect(examples).not.toContain("General fallback prose.");
    expect(examples).not.toContain("Global guide wording.");
  });
});
