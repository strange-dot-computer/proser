import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FileCredentialStore } from "../src/llm/credential-store.js";
import { loadConfig, resolveLayeredGuides, resolveStaticScanOptions } from "../src/workspace/config.js";

let root: string;
const dir = (relative: string) => path.join(root, relative);

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "proser-global-"));
  vi.spyOn(os, "homedir").mockReturnValue(dir("home"));
  vi.stubEnv("XDG_CONFIG_HOME", `  ${dir("xdg")}  `);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function put(relative: string, content: string) {
  const file = dir(relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

it("merges XDG, home, and repo config in order and makes em-dash lint opt-in", async () => {
  expect(resolveStaticScanOptions(await loadConfig(dir("repo"))).forbidEmDash).toBe(false);
  await put("xdg/proser/config.json", JSON.stringify({
    defaults: { provider: "openai", model: "xdg" },
    subagents: {
      type: "paseo",
      provider: "codex",
      coding: { mode: "code", model: "xdg" },
      exploration: { mode: "plan", thinking: "low" },
    },
  }));
  await put("home/.proser/config.json", JSON.stringify({
    defaults: { model: "home" }, lint: { forbidEmDash: true },
    subagents: { host: "home.example", coding: { model: "home" } },
  }));
  const config = await loadConfig(dir("repo"));
  expect(config.defaults).toEqual({ provider: "openai", model: "home" });
  expect(resolveStaticScanOptions(config).forbidEmDash).toBe(true);
  await put("repo/.proser/config.json", JSON.stringify({
    defaults: { model: "repo" }, lint: { forbidEmDash: false },
    subagents: { waitTimeout: "2m", exploration: { thinking: "high" } },
  }));
  const repoConfig = await loadConfig(dir("repo"));
  expect(repoConfig.defaults).toEqual({ provider: "openai", model: "repo" });
  expect(resolveStaticScanOptions(repoConfig).forbidEmDash).toBe(false);
  expect(repoConfig.subagents).toEqual({
    type: "paseo",
    provider: "codex",
    host: "home.example",
    waitTimeout: "2m",
    coding: { mode: "code", model: "home" },
    exploration: { mode: "plan", thinking: "high" },
  });
});

it("layers named and surface guides from XDG through the repo root", async () => {
  const layers = ["xdg/proser", "home/.proser", "repo/.proser", "repo"];
  const files = ["PRODUCT.md", "TASTE.md", "EDITORIAL.md", "surfaces/guide.md"];
  for (const layer of layers) {
    for (const file of files) await put(`${layer}/${file}`, layer);
  }
  const guides = await resolveLayeredGuides(dir("repo"), await loadConfig(dir("repo")), "guide");
  for (const slot of ["product", "taste", "editorial", "surface"] as const) {
    expect(guides[slot]).toBe(layers.join("\n\n"));
  }
});

it("writes credentials to an existing XDG directory until the home directory exists, then prefers home and falls back per provider", async () => {
  const credential = (key: string) => ({ type: "api_key" as const, key });
  await put("home/.pi/agent/auth.json", JSON.stringify({
    shared: credential("pi"), fallback: credential("pi"),
  }));
  await put("xdg/proser/auth.json", JSON.stringify({ shared: credential("xdg") }));
  const store = new FileCredentialStore();
  expect(await store.read("shared")).toEqual(credential("xdg"));
  await store.modify("legacy", async () => credential("legacy"));
  expect(JSON.parse(await readFile(dir("xdg/proser/auth.json"), "utf8")).legacy).toEqual(credential("legacy"));
  await mkdir(dir("home/.proser"));
  await store.modify("shared", async (current) => {
    expect(current).toEqual(credential("xdg"));
    return credential("home");
  });
  expect(JSON.parse(await readFile(dir("home/.proser/auth.json"), "utf8")).shared).toEqual(credential("home"));
  expect(await store.read("shared")).toEqual(credential("home"));
  expect(await store.read("legacy")).toEqual(credential("legacy"));
  expect(await store.read("fallback")).toEqual(credential("pi"));
  await store.delete("shared");
  expect(await store.read("shared")).toEqual(credential("pi"));
});

it("creates the canonical home auth file on a fresh install", async () => {
  const store = new FileCredentialStore();
  const credential = { type: "api_key" as const, key: "new" };
  await store.modify("provider", async () => credential);
  expect(JSON.parse(await readFile(dir("home/.proser/auth.json"), "utf8"))).toEqual({ provider: credential });
});
