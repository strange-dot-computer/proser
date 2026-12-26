import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/workspace/config.js";
import { validateAndWriteProserGuide } from "../src/workspace/editorial-guides.js";
import type { LlmRequest } from "../src/types.js";

let repoRoot: string;
const slogan = "Give readers the vocabulary they need to reason about the system.";
const checklist = Array.from({ length: 4 }, (_, i) => `- **Rule ${i}:** Avoid jargon.`).join("\n");
const guide = (file: string) => path.join(repoRoot, ".proser", file);

beforeEach(async () => {
  repoRoot = await mkdtemp(path.join(os.tmpdir(), "proser-guide-hygiene-"));
});
afterEach(async () => rm(repoRoot, { recursive: true, force: true }));

it("reports healthy missing directories and detects repo-local guide and coach-log drift", async () => {
  const { analyzeWorkspaceHygiene } = await import("../src/workspace/guide-hygiene.js");
  const config = await loadConfig(repoRoot);
  expect((await analyzeWorkspaceHygiene(repoRoot, config)).findings).toEqual([]);
  await mkdir(guide("surfaces"), { recursive: true });
  await mkdir(guide("state"));
  await writeFile(guide("PRODUCT.md"), slogan);
  await writeFile(guide("TASTE.md"), `${checklist}\n\n${slogan}\n\nIn READMEs, lead with a working example.`);
  await writeFile(guide("WRITER.md"), "word ".repeat(1100));
  await writeFile(guide("surfaces/readme.md"), "word ".repeat(470));
  config.docs.demo = { target: "missing.md", plan: "missing.plan.md", surface: "readme" };
  const patch = { trigger: "doc_patch", postLint: { dropped: [{ quote: "A repeated quote.", reason: "Context matters" }] } };
  const selection = { trigger: "candidate_selection", reason: "Better fit" };
  await writeFile(guide("state/coach-log.jsonl"), [patch, selection, patch, selection].map(record => JSON.stringify(record)).join("\n") + "\n{");
  const result = await analyzeWorkspaceHygiene(repoRoot, config);
  expect(new Set(result.findings.map(f => f.code))).toEqual(new Set([
    "writer-guide-budget", "orientation-checklist-accretion", "prohibitions-in-writer-guide",
    "cross-guide-slogan-duplication", "surface-qualifier-in-global-guide", "broken-config-paths",
    "repeated-lint-false-positives", "repeated-judge-overrides",
  ]));
  expect(result.metrics.writerGuideWords).toBeGreaterThan(1500);
  expect(result.findings.filter(f => f.code === "writer-guide-budget").every(f => f.severity === "advisory")).toBe(true);
  expect(result.findings.filter(f => f.code !== "writer-guide-budget").every(f => f.severity === "warning")).toBe(true);
  const { formatGuideDoctorReport } = await import("../src/roles/guide-doctor.js");
  expect(formatGuideDoctorReport({ ...result, auditFindings: [], proposals: [] })).toContain("- [advisory] ");
});

it("warns during guide saves without blocking them or warning on clean replacements", async () => {
  const config = await loadConfig(repoRoot);
  await mkdir(guide("."), { recursive: true });
  await writeFile(guide("PRODUCT.md"), slogan);
  const save = (content: string) => validateAndWriteProserGuide({ repoRoot, config, relativeFile: "TASTE.md", content });
  const content = `${checklist}\n\n${slogan}`;
  const result = await save(content);
  expect(result).toMatchObject({ ok: true, warnings: [expect.stringMatching(/checklist/i), expect.stringMatching(/prohibition/i), expect.stringMatching(/repeat/i)] });
  expect(await readFile(guide("TASTE.md"), "utf8")).toBe(content + "\n");
  expect(await save("Use concrete examples.")).toMatchObject({ ok: true, warnings: [] });
});

it("audits guide evidence, retains only safe proposals, and degrades to deterministic results", async () => {
  const { runGuideDoctor } = await import("../src/roles/guide-doctor.js");
  const config = await loadConfig(repoRoot);
  await mkdir(guide("state"), { recursive: true });
  await writeFile(guide("TASTE.md"), checklist);
  await writeFile(guide("state/shadow-rubric.md"), "RUBRIC EVIDENCE");
  const valid = { file: "TASTE.md", summary: "Consolidate orientation", content: "Lead with the reader's task." };
  const complete = vi.fn(async (_request: LlmRequest) => ({
    text: "", stopReason: "toolUse", toolCalls: [{
      id: "audit", name: "submit_guide_audit", arguments: {
        findings: ["The checklist obscures priorities."],
        proposals: [valid, { ...valid, file: "../README.md" }, { ...valid, file: "WRITER.md", content: "Bad \u2014 punctuation" }, null],
      },
    }],
  }));
  config.roles.tasteObserver = { provider: "test", model: "test" };
  const params = { repoRoot, config, llm: { complete } };
  const result = await runGuideDoctor(params);
  expect(result.proposals).toEqual([valid]);
  expect(result.auditFindings).toEqual(["The checklist obscures priorities."]);
  expect(complete.mock.calls[0][0]).toMatchObject({ role: "tasteObserver", tools: [expect.objectContaining({ name: "submit_guide_audit" })] });
  expect(JSON.stringify(complete.mock.calls[0][0].messages)).toContain("RUBRIC EVIDENCE");
  expect(await readFile(guide("TASTE.md"), "utf8")).toBe(checklist);
  complete.mockRejectedValueOnce(new Error("offline"));
  expect(await runGuideDoctor(params)).toMatchObject({ findings: result.findings, llmAuditWarning: expect.stringContaining("offline") });
  expect(await runGuideDoctor({ repoRoot, config })).toMatchObject({ findings: result.findings, llmAuditWarning: expect.any(String) });
});

it("ignores symlinked state evidence before sending the audit request", async () => {
  const { runGuideDoctor } = await import("../src/roles/guide-doctor.js");
  const config = await loadConfig(repoRoot);
  config.roles.tasteObserver = { provider: "test", model: "test" };
  const external = path.join(repoRoot, "unrelated-state");
  await mkdir(external);
  await writeFile(path.join(external, "shadow-rubric.md"), "UNRELATED RUBRIC");
  await writeFile(path.join(external, "coach-log.jsonl"), '{"trigger":"candidate_selection","reason":"UNRELATED SELECTION"}\n');
  const complete = vi.fn(async (_request: LlmRequest) => ({
    text: '{"findings":[]}', stopReason: "stop", toolCalls: [],
  }));

  await mkdir(guide("state"), { recursive: true });
  await symlink(path.join(external, "shadow-rubric.md"), guide("state/shadow-rubric.md"));
  const audit = () => runGuideDoctor({ repoRoot, config, llm: { complete } });
  await audit();
  expect(JSON.parse(complete.mock.calls[0][0].messages[0].content as string).shadowRubric).toBeNull();

  await rm(guide("state"), { recursive: true });
  await symlink(external, guide("state"));
  expect((await audit()).metrics.recentJudgeOverrides).toBe(0);
  const evidence = JSON.stringify(complete.mock.calls[1][0].messages);
  expect(evidence).not.toContain("UNRELATED");
});

it("drops a proposal when a registered target aliases the guide", async () => {
  const { runGuideDoctor } = await import("../src/roles/guide-doctor.js");
  const config = await loadConfig(repoRoot);
  config.roles.tasteObserver = { provider: "test", model: "test" };
  config.docs.alias = { target: "alias.md", surface: "guide" };
  await mkdir(guide("."));
  await writeFile(guide("TASTE.md"), "Original guide.");
  await symlink(guide("TASTE.md"), path.join(repoRoot, "alias.md"));
  const content = "Replacement guide.";
  const result = await runGuideDoctor({
    repoRoot,
    config,
    llm: { async complete() {
      return {
        text: JSON.stringify({ findings: [], proposals: [{ file: "TASTE.md", summary: "Rewrite", content }] }),
        stopReason: "stop", toolCalls: [],
      };
    } },
  });
  expect(result.llmAuditWarning).toBeUndefined();
  expect(result.proposals).toEqual([]);
});

it("accepts absent default plans and checks explicit guide paths, targets and custom plans", async () => {
  const { analyzeWorkspaceHygiene } = await import("../src/workspace/guide-hygiene.js");
  const config = await loadConfig(repoRoot);
  await mkdir(path.join(repoRoot, "directory.md"));
  await writeFile(path.join(repoRoot, "README.md"), "Existing target.");
  config.docs = {
    customKey: { target: "README.md", plan: ".proser/plans/readme.plan.md", surface: "readme" },
    other: { target: "directory.md", plan: ".proser/plans/other.plan.md", surface: "guide" },
    custom: { target: "README.md", plan: "directory.md", surface: "readme" },
  };
  config.guides = { taste: ["README.md", "missing-taste.md"], surfaces: { guide: "missing-surface.md" } };
  const result = await analyzeWorkspaceHygiene(repoRoot, config);
  const message = result.findings.find(f => f.code === "broken-config-paths")?.message ?? "";
  for (const key of ["docs.other.target", "docs.custom.plan", "guides.taste", "guides.surfaces.guide"]) {
    expect(message).toContain(key);
  }
  expect(message).not.toContain(".plan.md");
  expect(message).not.toContain("README.md");
});

it("does not warn on budget growth but warns on emphasized prohibitions", async () => {
  const { checkGuideWriteHygiene } = await import("../src/workspace/guide-hygiene.js");
  const original = { "WRITER.md": "word ".repeat(1600) };
  expect(checkGuideWriteHygiene("WRITER.md", "word ".repeat(1550), original)).toEqual([]);
  expect(checkGuideWriteHygiene("WRITER.md", "word ".repeat(1601), original)).toEqual([]);
  expect(checkGuideWriteHygiene("TASTE.md", "word ".repeat(451), { "TASTE.md": "word ".repeat(500) })).toEqual([]);
  expect(checkGuideWriteHygiene("WRITER.md", Array(4).fill("- **Avoid jargon.**").join("\n"))).toEqual([expect.stringContaining("prohibitions")]);
  expect(checkGuideWriteHygiene("WRITER.md", Array(4).fill("- Flag the default CLI option.").join("\n"))).toEqual([]);
});

it("matches slogans across all peers without bridging paragraphs", async () => {
  const { checkGuideWriteHygiene } = await import("../src/workspace/guide-hygiene.js");
  expect(checkGuideWriteHygiene("TASTE.md", slogan, { "PRODUCT.md": slogan, "WRITER.md": slogan })).toEqual([
    expect.stringContaining("PRODUCT.md and TASTE.md"), expect.stringContaining("TASTE.md and WRITER.md"),
  ]);
  expect(checkGuideWriteHygiene("TASTE.md", "Give readers the vocabulary they\n\n   \nneed to reason about the system.", { "PRODUCT.md": slogan })).toEqual([]);
});

it("preserves the first complete coach-log entry on the byte boundary", async () => {
  const { readRecentGuideFriction } = await import("../src/workspace/guide-hygiene.js");
  await mkdir(guide("state"), { recursive: true });
  const first = '{"trigger":"candidate_selection","reason":"First complete entry"}\n';
  const rest = "x".repeat(256 * 1024 - first.length);
  const log = guide("state/coach-log.jsonl");
  await writeFile(log, "skipped\n" + first + rest);
  expect((await readRecentGuideFriction(repoRoot)).overrides).toEqual([{ doc: "", reason: "First complete entry" }]);
  await writeFile(log, "skipped" + first + rest);
  expect((await readRecentGuideFriction(repoRoot)).overrides).toEqual([]);
});
