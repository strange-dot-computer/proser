import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadState, saveState } from "../src/workspace/state.js";

it("ignores legacy workspace state and creates the runtime ignore file on a standalone write", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-workspace-state-"));
  try {
    await mkdir(path.join(repoRoot, ".proser"));
    const legacy = path.join(repoRoot, ".proser/state.json");
    await writeFile(legacy, '{"docs":{"legacy":{}}}');
    expect(await loadState(repoRoot)).toEqual({ docs: {} });

    const state = { docs: {} };
    await saveState(repoRoot, state);
    expect(await readFile(path.join(repoRoot, ".proser/state/.gitignore"), "utf8")).toBe("*\n");
    expect(JSON.parse(await readFile(path.join(repoRoot, ".proser/state/state.json"), "utf8"))).toEqual(state);
    expect(await readFile(legacy, "utf8")).toBe('{"docs":{"legacy":{}}}');
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});
