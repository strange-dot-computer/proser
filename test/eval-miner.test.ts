import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { estimateExtractionInputTokens, extractCorpus, indexCorpus, sliceFeedbackWindows } from "../src/eval/miner.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "proser-miner-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const critique = "  The tone is too stiff.\nMake the opening warmer.  ";
const turns = [
  ["user", "Help revise docs/guide.md"],
  ["assistant", "We can revise docs/guide.md."],
  ["user", "Try an opening."],
  ["assistant", "The system provides an interface."],
  ["user", critique],
  ["assistant", "Start with your first project."],
];

async function transcript(file: string, rows: unknown[]) {
  const target = path.join(root, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, rows.map((row) => JSON.stringify(row)).join("\n"));
}

async function nativeSessions() {
  const noise = [
    "The following is the Codex agent history and approval evidence",
    "<paseo-system>Revise README.md</paseo-system>",
    "You are performing a READ-ONLY codebase investigation for Proser. Check README.md",
  ];
  await transcript(".codex/sessions/2026/codex.jsonl", [
    { type: "session_meta", payload: { id: "codex", cwd: "/work/Atlas/.claude/worktrees/draft" } },
    ...[...turns, ...noise.map((message) => ["user", message])].map(([role, message]) => ({
      type: "response_item", payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text: message }] },
    })),
  ]);
  await transcript(".gemini/antigravity-cli/brain/agy/.system_generated/logs/transcript.jsonl",
    turns.map(([role, message], index) => role === "user"
      ? { type: "USER_INPUT", source: "USER_EXPLICIT", content: `<USER_REQUEST>${message}</USER_REQUEST>${index === 0 ? "<ADDITIONAL_METADATA>/work/Birch</ADDITIONAL_METADATA>" : ""}` }
      : index === 5 ? { type: "PLANNER_RESPONSE", response: message } : { type: "PLANNER_RESPONSE", content: message }));
  await transcript(".pi/agent/sessions/repo/pi.jsonl", [
    { type: "session", id: "pi", cwd: "/work/Cedar" },
    ...turns.map(([role, content]) => ({ type: "message", message: { role, content } })),
  ]);
}

it("indexes all three native schemas while excluding automated turns", async () => {
  await nativeSessions();
  const index = await indexCorpus({ repoRoot: root, homeDir: root });
  expect(index.sessions.map(({ repo, userTurns }) => [repo, userTurns])).toEqual([
    ["Atlas", 3], ["Birch", 3], ["Cedar", 3],
  ]);
  expect(JSON.parse(await readFile(path.join(root, ".proser/state/evals/corpus/index.json"), "utf8"))).toEqual(index);
  const filtered = await indexCorpus({ repoRoot: root, homeDir: root, repos: ["Atlas", "Cedar"] });
  expect(filtered.sessions.map(({ repo }) => repo)).toEqual(["Atlas", "Cedar"]);
  const windows = await sliceFeedbackWindows(index.sessions);
  expect(windows).toHaveLength(3);
  for (const window of windows) expect(window).toMatchObject({
    docPath: "docs/guide.md", userCritiqueVerbatim: critique,
    draftBeforeExcerpt: "The system provides an interface.",
    draftAfterExcerpt: "Start with your first project.",
  });
});

it("bounds serialized windows and excludes revisions beyond the next user turn", async () => {
  const rows = [
    { role: "user", content: "Revise README.md" },
    { role: "assistant", content: "Before 📝\n".repeat(1000) },
    { role: "user", content: critique },
    { role: "assistant", content: "After 📝\n".repeat(1000) },
    { role: "user", content: "What changed?" },
    { role: "assistant", content: "Unrelated response" },
  ];
  await transcript("pi.jsonl", rows.map((message) => ({ type: "message", message })));
  const [window] = await sliceFeedbackWindows([{
    sessionId: "pi", repo: "PuddleDB", source: "pi", transcriptPath: path.join(root, "pi.jsonl"),
    userTurns: 3, docMentions: 2, writeSignalDensity: 1,
  }]);
  expect(Buffer.byteLength(JSON.stringify(window))).toBeLessThanOrEqual(12_000);
  expect(Buffer.byteLength(JSON.stringify(window))).toBeGreaterThan(4_000);
  expect(estimateExtractionInputTokens(window)).toBeLessThan(4_000);
  expect(window.userCritiqueVerbatim).toBe(critique);
  expect(window.draftAfterExcerpt).toMatch(/^After 📝/);
  expect(window.draftAfterExcerpt).not.toContain("Unrelated");
});

it("checks the full input budget before dispatch and resumes completed and empty results", async () => {
  const windows = turns.slice(0, 3).map((_, turnIndex) => ({
    id: `window-${turnIndex}`, sessionId: "pi", repo: "PuddleDB" as const, docPath: "README.md", turnIndex,
    draftBeforeExcerpt: "The system provides an interface.", userCritiqueVerbatim: critique,
    draftAfterExcerpt: "Start with your first project.",
  }));
  const complete = vi.fn()
    .mockResolvedValueOnce({ text: JSON.stringify({
      surface: "readme", rejectedExcerpt: "provides an interface", acceptedExcerpt: "your first project",
      failureTags: ["stiff"], generalizability: "durable_taste",
    }), stopReason: "stop", toolCalls: [] })
    .mockResolvedValue({ text: "null", stopReason: "stop", toolCalls: [] });
  const options = { repoRoot: root, windows, llm: { complete } };
  await extractCorpus({ ...options, maxTokens: 1 });
  expect(complete).not.toHaveBeenCalled();
  await extractCorpus({ ...options, maxTokens: estimateExtractionInputTokens(windows[0]) });
  expect(complete).toHaveBeenCalledTimes(1);
  await extractCorpus({ ...options, maxWindows: 1 });
  expect(complete).toHaveBeenCalledTimes(2);
  await extractCorpus({ ...options, tier: "M" });
  await extractCorpus({ ...options, tier: "M" });
  expect(complete).toHaveBeenCalledTimes(3);
  const rows = (await readFile(path.join(root, ".proser/state/evals/corpus/extracted.jsonl"), "utf8")).trim().split("\n");
  expect(rows.map((row) => JSON.parse(row))).toEqual([expect.objectContaining({
    id: "window-0", userCritiqueVerbatim: critique, acceptedExcerpt: "your first project",
  })]);
});

it("spreads the session cap across repositories while keeping each repo's rank", async () => {
  const makeWindow = (id: string, repo: "verdict" | "Protorip" | "PuddleDB") => ({
    id, sessionId: id, repo, docPath: "README.md", turnIndex: 5,
    draftBeforeExcerpt: "Original", userCritiqueVerbatim: critique, draftAfterExcerpt: "Revision",
  });
  const complete = vi.fn().mockResolvedValue({ text: "null", stopReason: "stop", toolCalls: [] });
  const result = await extractCorpus({
    repoRoot: root,
    windows: [
      makeWindow("verdict-first", "verdict"),
      makeWindow("verdict-second", "verdict"),
      makeWindow("protorip-first", "Protorip"),
      makeWindow("puddle-first", "PuddleDB"),
    ],
    maxSessions: 2,
    llm: { complete },
  });
  expect(result.processedWindowIds).toEqual(["verdict-first", "protorip-first"]);
  expect(complete).toHaveBeenCalledTimes(2);
});

const target = "docs/introduction.md";
const rejected = "Our system provides a set of comprehensive capabilities.";
const revised = "Start with a single project.";
const commentary = "Updated docs/introduction.md and docs/internal/guides/introduction.md.";
const patch = [
  "*** Begin Patch", `*** Update File: ${target}`, "@@", `-${rejected}`, `+${revised}`, "*** End Patch",
].join("\n");

it.each([
  {
    source: "antigravity" as const,
    user: (content: string) => ({ type: "USER_INPUT", source: "USER_EXPLICIT", content: `<USER_REQUEST>${content}</USER_REQUEST>` }),
    assistant: (response: string) => ({ type: "PLANNER_RESPONSE", response }),
    edit: { type: "PLANNER_RESPONSE", tool_calls: [
      { name: "edit_file", args: { Path: JSON.stringify("/work/protorip/docs/introduction.md"), Target: JSON.stringify(rejected), Replacement: JSON.stringify(revised) } },
    ] },
  },
  {
    source: "codex" as const,
    user: (content: string) => ({ type: "response_item", payload: { type: "message", role: "user", content } }),
    assistant: (content: string) => ({ type: "response_item", payload: { type: "message", role: "assistant", content } }),
    edit: { type: "response_item", payload: { type: "function_call", name: "apply_patch", arguments: JSON.stringify({ patch }) } },
  },
  {
    source: "pi" as const,
    user: (content: string) => ({ type: "message", message: { role: "user", content } }),
    assistant: (content: string) => ({ type: "message", message: { role: "assistant", content } }),
    edit: { type: "message", message: {
      role: "toolResult", toolName: "proser_dispatch_writer", details: { status: "ok", target },
      content: [{ type: "text", text: `Updated ${target}.\nDiff:\n--- a/${target}\n+++ b/${target}\n@@ -1,1 +1,1 @@\n-${rejected}\n+${revised}` }],
    } },
  },
])("recovers $source tool drafts without losing the selected document", async ({ source, user, assistant, edit }) => {
  await transcript("session.jsonl", [
    user(`Revise ${target}.`), assistant(commentary),
    user(critique), edit, assistant(commentary),
    user("Thanks."), assistant("Unrelated."),
  ]);
  const windows = await sliceFeedbackWindows([{
    source, sessionId: source, repo: "Protorip", transcriptPath: path.join(root, "session.jsonl"),
    userTurns: 3, docMentions: 2, writeSignalDensity: 1,
  }]);
  expect(windows).toEqual([expect.objectContaining({
    docPath: target,
    userCritiqueVerbatim: critique,
    draftBeforeExcerpt: rejected,
    draftAfterExcerpt: revised,
  })]);
});

it("uses consecutive Antigravity writes as draft snapshots despite cross-repo references", async () => {
  const user = (content: string) => ({
    type: "USER_INPUT", source: "USER_EXPLICIT",
    content: `<USER_REQUEST>${content}</USER_REQUEST><ADDITIONAL_METADATA>/work/PuddleDB/reference.md</ADDITIONAL_METADATA>`,
  });
  const write = (draft: string) => ({
    type: "PLANNER_RESPONSE", content: commentary,
    tool_calls: [{
      name: "write_file",
      args: { Path: JSON.stringify(`/work/Protorip/${target}`), Content: JSON.stringify(draft) },
    }],
  });
  await transcript(".gemini/antigravity-cli/brain/writes/.system_generated/logs/transcript.jsonl", [
    user(`Draft ${target}.`), write(rejected),
    user(critique), write(revised),
    user("Thanks."),
  ]);
  const index = await indexCorpus({ repoRoot: root, homeDir: root });
  expect(index.sessions.map(({ repo }) => repo)).toEqual(["Protorip"]);
  expect(await sliceFeedbackWindows(index.sessions)).toEqual([expect.objectContaining({
    docPath: target, draftBeforeExcerpt: rejected, draftAfterExcerpt: revised,
  })]);
});

it("checkpoints invalid JSON, invalid schema, and non-verbatim excerpts before extracting the next window", async () => {
  const windows = Array.from({ length: 4 }, (_, turnIndex) => ({
    id: `invalid-test-${turnIndex}`, sessionId: "pi", repo: "PuddleDB" as const, docPath: "README.md", turnIndex,
    draftBeforeExcerpt: "The system provides an interface.", userCritiqueVerbatim: critique,
    draftAfterExcerpt: "Start with your first project.",
  }));
  const valid = {
    surface: "readme", rejectedExcerpt: "provides an interface", acceptedExcerpt: "your first project",
    failureTags: ["stiff"], generalizability: "durable_taste",
  };
  const complete = vi.fn();
  for (const text of ["{", "{}", JSON.stringify({ ...valid, acceptedExcerpt: "your project" }), JSON.stringify(valid)]) {
    complete.mockResolvedValueOnce({ text, stopReason: "stop", toolCalls: [] });
  }
  const options = { repoRoot: root, windows, llm: { complete } };
  const result = await extractCorpus(options);
  expect(result).toMatchObject({ attemptedWindows: 4, skippedInvalidWindows: 3, records: [{ id: windows[3].id }] });
  const checkpoint = await readFile(path.join(root, ".proser/state/evals/corpus/checkpoint.json"), "utf8");
  expect(JSON.parse(checkpoint).processedWindowIds).toEqual(windows.slice(0, 3).map(({ id }) => id));
  expect(await extractCorpus(options)).toMatchObject({ attemptedWindows: 0, skippedInvalidWindows: 0 });
  expect(complete).toHaveBeenCalledTimes(4);
});
