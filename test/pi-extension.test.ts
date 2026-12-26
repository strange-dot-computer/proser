import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerProserPiExtension, type PiExtensionApiLike } from "../src/pi/extension.js";
import type { LlmClient, LlmRequest, LlmResponse } from "../src/types.js";
import { initWorkspace, loadConfig, saveConfig } from "../src/workspace/config.js";
import { loadShadowRubric, saveShadowRubric } from "../src/workspace/shadow-rubric.js";
import { loadState, saveState, loadScanSnapshot } from "../src/workspace/state.js";

const tempDirs: string[] = [];

async function makeTempRepo(options?: { registerReadme?: boolean }): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "proser-pi-ext-"));
  tempDirs.push(dir);
  await initWorkspace(dir, {
    ...(options?.registerReadme === false ? {} : { targetDoc: "README.md", surface: "readme" }),
    provider: "opencode",
    model: "gemini-4-neon",
  });
  await writeFile(path.join(dir, "README.md"), "# Demo\n\nInitial text.\n", "utf8");
  await writeFile(path.join(dir, "TASTE.md"), "PI_TASTE_TOKEN: peer engineer.", "utf8");
  return dir;
}

function createHarness() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<any>>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  let activeTools: string[] = ["read", "write", "edit", "bash"];
  const statuses: string[] = [];
  const entries: unknown[] = [];
  const notices: string[] = [];

  const fakePi: PiExtensionApiLike = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    setActiveTools(names) {
      activeTools = [...names];
    },
    getActiveTools() {
      return [...activeTools];
    },
    sendUserMessage() {},
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
  };

  return {
    fakePi,
    entries,
    handlers,
    tools,
    commands,
    getActiveTools: () => activeTools,
    statuses,
    notices,
    makeCtx(repo: string) {
      return {
        cwd: repo,
        sessionManager: { getBranch: () => entries },
        ui: {
          notify: (msg: string) => notices.push(msg),
          setStatus: (_id: string, text: string | undefined) => {
            if (text) statuses.push(text);
          },
        },
      };
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Proser interactive Pi extension", () => {
  it("patches multiple operations atomically, records provenance and reports seam review", async () => {
    const repo = await makeTempRepo();
    const file = path.join(repo, "README.md");
    await writeFile(file, "# Demo\n\nInitial text.\n\nKeep this sentence.\n\nRemove this.\n");
    const folder = path.join(repo, ".proser/state/explorations/readme");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "sample.json"), JSON.stringify({ id: "sample", doc: "README.md", ranked: [{ rank: 1, text: "Use a similar split." }] }));
    const h = createHarness();
    let fail = false;
    await writeFile(path.join(repo, ".proser/REVIEW.md"), "Prefer concrete phrases.");
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo, defaultDoc: "README.md", llmOverride: {
      async complete(req) {
        const tool = req.tools?.[0].name;
        if (fail && !tool) throw new Error("Unavailable");
        if (tool) {
          const result = tool === "submit_compiled_review"
            ? { rules: [{ id: "voice", rule: "Prefer concrete phrases", kind: "focused_scan" }] }
            : tool === "submit_lint_scan"
              ? { findings: [{ quote: "Use a similar approach.", detail: "Be concrete.", suggestion: "Clarify." }] }
              : { verdicts: [{ id: "1", verdict: "keep_advisory", suggestion: "Use a command." }] };
          return { text: JSON.stringify(result), toolCalls: [], stopReason: "stop" };
        }
        expect(JSON.stringify(req.messages)).toContain("Patched document");
        return { text: JSON.stringify({ findings: ["Check the transition."] }), toolCalls: [], stopReason: "stop" };
      },
    } });
    const patch = (ops: object[]) => h.tools.get("patch_doc").execute("id", { ops }, undefined, undefined, h.makeCtx(repo));
    const result = await patch([
      { op: "replace", target: "1.1", explore_ref: "explore:sample:1", with_text: "Use a similar approach." },
      { op: "replace_span", span: "Keep this", with_text: "Retain this" },
      { op: "delete", target: "1.3" },
    ]);
    const expected = "# Demo\n\nUse a similar approach.\n\nRetain this sentence.\n";
    expect(await readFile(file, "utf8")).toBe(expected);
    expect(result.details.seamReview.findings).toEqual(["Check the transition."]);
    expect(result.details.postLint.findings[0].severity).toBe("advisory");
    expect(await loadScanSnapshot(repo, "readme")).toEqual(result.details.postScan);
    const log = await readFile(path.join(repo, ".proser/state/coach-log.jsonl"), "utf8");
    expect(log).toContain("explore:sample:1");
    expect(log).toContain("doc_patch");
    expect((await loadState(repo)).docs.readme.lastCompiledHash).toBeTruthy();
    expect((await patch([{ op: "replace_span", span: "missing", with_text: "bad" }])).details.error).toBe("patch_failed");
    expect(await readFile(file, "utf8")).toBe(expected);
    fail = true;
    const degraded = await patch([{ op: "replace_span", span: "Retain", with_text: "Keep" }]);
    expect(degraded.details.seamReview.warning).toContain("Unavailable");
    expect(degraded.details.postLint.findings[0].severity).toBe("advisory");
    await rm(path.join(repo, ".proser/state/coach-log.jsonl"));
    await mkdir(path.join(repo, ".proser/state/coach-log.jsonl"));
    const scanPath = path.join(repo, ".proser/state/facts/readme.scan.json");
    await rm(scanPath);
    await mkdir(scanPath);
    const persisted = await patch([{ op: "replace_span", span: "Keep", with_text: "Retain" }]);
    expect(persisted.details.error).toBeUndefined();
    expect(persisted.details.published).toBe(true);
    expect(persisted.details.persistenceWarnings).toEqual(expect.arrayContaining([expect.stringContaining("Coach log"), expect.stringContaining("Scan snapshot")]));
    expect(persisted.details.postLint.findings[0].severity).toBe("advisory");
    expect(await readFile(file, "utf8")).toContain("Retain this sentence.");

  });

  it("rejects patch targets outside the allowed Markdown document boundary", async () => {
    const repo = await makeTempRepo();
    const outside = await makeTempRepo();
    await mkdir(path.join(repo, "src"));
    await writeFile(path.join(repo, "src/types.ts"), "Original");
    await writeFile(path.join(repo, ".proser/state/private.md"), "Original");
    await writeFile(path.join(repo, ".proser/guide.md"), "Original");
    await writeFile(path.join(outside, "outside.md"), "Original");
    await symlink(path.join(outside, "outside.md"), path.join(repo, "escape.md"));
    const h = createHarness();
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo, defaultDoc: "README.md" });
    for (const doc of ["src/types.ts", ".proser/state/private.md", ".proser/guide.md", "escape.md"]) {
      const result = await h.tools.get("patch_doc").execute("id", { doc, ops: [{ op: "replace_span", span: "Original", with_text: "Changed" }] }, undefined, undefined, h.makeCtx(repo));
      expect(result.details.error, doc).toBe("patch_failed");
      expect(await readFile(path.join(repo, doc), "utf8")).toBe("Original");
    }
  });

  it("lints assembled and selected drafts after publication", async () => {
    const repo = await makeTempRepo();
    const run = ".proser/state/runs/readme/run";
    await mkdir(path.join(repo, run), { recursive: true });
    await writeFile(path.join(repo, run, "review.json"), JSON.stringify({ target: "README.md", postScan: { lintIssues: ["stale"] } }));
    await writeFile(path.join(repo, run, "candidate-1.md"), "# Demo\n\nSelected phrase.\n");
    await writeFile(path.join(repo, ".proser/REVIEW.md"), "Prefer concrete phrases.");
    const h = createHarness();
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo, defaultDoc: "README.md", llmOverride: {
      async complete(req) {
        const tool = req.tools?.[0].name;
        const draft = await readFile(path.join(repo, "README.md"), "utf8");
        const quote = draft.includes("Assembled phrase.") ? "Assembled phrase." : "Selected phrase.";
        if (tool !== "submit_compiled_review") expect(JSON.stringify(req.messages)).toContain(quote);
        const result = tool === "submit_compiled_review"
          ? { rules: [{ id: "voice", rule: "Prefer concrete phrases", kind: "focused_scan" }] }
          : tool === "submit_lint_scan"
            ? { findings: [{ quote, detail: "Be concrete.", suggestion: "Clarify." }] }
            : { verdicts: [{ id: "1", verdict: "keep_advisory", suggestion: "Use a command." }] };
        return { text: JSON.stringify(result), toolCalls: [], stopReason: "stop" };
      },
    } });
    const call = (name: string, params: object) => h.tools.get(name).execute("id", params, undefined, undefined, h.makeCtx(repo));
    for (const [name, params, expected] of [
      ["assemble_draft", { run_dir: run, base: "candidate-1", ops: [{ op: "replace", target: "1.1", with_text: "Assembled phrase." }] }, "# Demo\n\nAssembled phrase.\n"],
      ["select_draft", { run_dir: run, candidate: 1 }, "# Demo\n\nSelected phrase.\n"],
    ] as const) {
      const reviewPath = path.join(repo, run, "review.json");
      const before = JSON.parse(await readFile(reviewPath, "utf8"));
      before.postScan = { lintIssues: ["stale"] };
      await writeFile(reviewPath, JSON.stringify(before));
      const result = await call(name, params);
      expect(await readFile(path.join(repo, "README.md"), "utf8")).toBe(expected);
      expect(result.content[0].text).toContain("Lint warnings:");
      expect(result.content[0].text).toContain("Use a command.");
      expect(result.details.lintWarnings[0].severity).toBe("advisory");
      const review = JSON.parse(await readFile(path.join(repo, run, "review.json"), "utf8"));
      expect(review.postScan).toEqual({ lintIssues: result.details.postLint.deterministic });
      expect(review.postLint).toEqual(result.details.postLint);
      expect(review.postLint.findings[0].quote).toContain(name === "assemble_draft" ? "Assembled" : "Selected");
    }
    const otherReview = { target: "OTHER.md", postScan: { lintIssues: ["other"] }, postLint: { other: true }, selectedOverride: { candidate: 9 } };
    await writeFile(path.join(repo, run, "review.json"), JSON.stringify(otherReview));
    await call("select_draft", { run_dir: run, candidate: 1 });
    expect(JSON.parse(await readFile(path.join(repo, run, "review.json"), "utf8"))).toEqual(otherReview);
  });

  it("rejects an assembly run through a symlinked runs directory", async () => {
    const repo = await makeTempRepo();
    const outside = await mkdtemp(path.join(os.tmpdir(), "proser-outside-"));
    tempDirs.push(outside);
    await mkdir(path.join(outside, "readme", "run"), { recursive: true });
    const runs = path.join(repo, ".proser/state/runs");
    await rm(runs, { recursive: true, force: true });
    await symlink(outside, runs);
    const h = createHarness();
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo, defaultDoc: "README.md" });
    const result = await h.tools.get("assemble_draft").execute("id", { doc: "README.md", run_dir: ".proser/state/runs/readme/run" }, undefined, undefined, h.makeCtx(repo));
    expect(JSON.stringify(result)).toContain("Invalid run directory");
  });

  it("configures a repo-only brief and routes plan tools to it", async () => {
    const repo = await makeTempRepo();
    await writeFile(path.join(repo, ".proser/config.json"), JSON.stringify({ custom: true, docs: {} }));
    await mkdir(path.join(repo, "docs"));
    await writeFile(path.join(repo, "docs/brief.md"), "Original brief\n");
    const globalHome = await mkdtemp(path.join(os.tmpdir(), "proser-global-"));
    tempDirs.push(globalHome);
    await mkdir(path.join(globalHome, ".config/proser"), { recursive: true });
    await writeFile(path.join(globalHome, ".config/proser/config.json"), JSON.stringify({ defaults: { provider: "secret-provider", model: "secret-model" } }));
    const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(globalHome);
    const h = createHarness();
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo, defaultDoc: "README.md" });
    const ctx = h.makeCtx(repo);
    const call = (name: string, params: object) => h.tools.get(name).execute("id", params, undefined, undefined, ctx);
    expect((await call("configure_doc", { plan: "docs/brief.md", surface: "guide", peer_docs: ["README.md"] })).details.ok).toBe(true);
    const saved = JSON.parse(await readFile(path.join(repo, ".proser/config.json"), "utf8"));
    expect(saved).toEqual({ custom: true, docs: { readme: { target: "README.md", surface: "guide", plan: "docs/brief.md", peerDocs: ["README.md"] } } });
    expect((await call("configure_doc", { plan: "README.md" })).details.ok).toBe(false);
    expect((await call("configure_doc", { plan: ".proser/state/shadow-rubric.json" })).details.ok).toBe(false);
    expect((await call("configure_doc", { plan: "../outside.md" })).details.ok).toBe(false);
    expect((await call("configure_doc", { plan: "" })).details.ok).toBe(false);
    await h.handlers.get("session_start")![0]({}, ctx);
    expect(h.getActiveTools()).toContain("configure_doc");
    expect(h.getActiveTools()).toContain("explore_wording");
    const listed = JSON.parse((await call("list_docs", { format: "json" })).content[0].text);
    expect(listed.some((entry: { path: string }) => entry.path === "docs/brief.md")).toBe(false);
    expect(await h.handlers.get("tool_call")![0]({ toolName: "edit", input: { path: "docs/brief.md" } }, ctx)).toBeUndefined();
    expect((await call("read_plan", {})).content[0].text).toContain("Original brief");
    await call("write_plan", { content: "Updated brief" });
    expect(await readFile(path.join(repo, "docs/brief.md"), "utf8")).toBe("Updated brief\n");
    const removed = await call("configure_doc", { doc: "readme", remove: true });
    expect(removed.details).toMatchObject({ ok: true, slug: "readme", removed: true });
    const afterRemove = JSON.parse(await readFile(path.join(repo, ".proser/config.json"), "utf8"));
    expect(afterRemove.docs).toEqual({});
    homeSpy.mockRestore();
  });

  it("restores workspace state when the session tree changes", async () => {
    const repo = await makeTempRepo();
    const h = createHarness();
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo });
    const ctx = h.makeCtx(repo);
    await h.commands.get("proser-doc").handler("README.md", ctx);
    expect(h.statuses.at(-1)).toContain("README.md");
    h.entries.length = 0;
    await h.handlers.get("session_tree")![0]({}, ctx);
    expect(h.statuses.at(-1)).toContain("multi-doc");
  });

  it("lists 100 docs in a compact table and exposes full records in JSON mode", async () => {
    const repo = await makeTempRepo();
    await mkdir(path.join(repo, "docs"));
    await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        writeFile(path.join(repo, "docs", `guide-${i}.md`), "# Guide\n"),
      ),
    );
    const h = createHarness();
    registerProserPiExtension(h.fakePi);
    const list = (params: object) =>
      h.tools.get("list_docs").execute("list", params, undefined, undefined, h.makeCtx(repo));

    const table = (await list({ directory: "docs" })).content[0].text;
    expect(Buffer.byteLength(table)).toBeLessThan(10_000);
    expect(table.split("\n")).toHaveLength(101);
    expect(table).toContain("path\tsurface\tbrief\twriterTurns\tflags");
    const json = (await list({ directory: "docs", format: "json" })).content[0].text;
    expect(JSON.parse(json)).toHaveLength(100);
  });

  it("writes allowed editorial guides in the active worktree and rejects unsafe edits", async () => {
    const root = await makeTempRepo();
    const worktree = await makeTempRepo();
    await saveConfig(worktree, { ...await loadConfig(worktree), lint: { forbidEmDash: true } });
    const h = createHarness();
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: worktree });
    const ctx = h.makeCtx(root);
    const update = (file: string, content: string) =>
      h.tools.get("update_guide").execute("guide", { file, content }, undefined, undefined, ctx);

    expect((await update("TASTE.md", "# Taste\n\nLead with the reader's task.")).details.ok).toBe(true);
    const guide = path.join(worktree, ".proser", "TASTE.md");
    expect(await readFile(guide, "utf8")).toContain("Lead with the reader's task.");
    await expect(readFile(path.join(root, ".proser", "TASTE.md"))).rejects.toMatchObject({ code: "ENOENT" });
    for (const file of ["README.md", "../TASTE.md", "surfaces/../../README.md"]) {
      expect((await update(file, "Changed")).details.ok).toBe(false);
    }
    expect((await update("TASTE.md", "### Feedback history\n\nAvoid this.")).details.ok).toBe(false);
    expect((await update("TASTE.md", "Use short paragraphs \u2014 when helpful.")).details.ok).toBe(false);
    expect(await readFile(guide, "utf8")).toContain("Lead with the reader's task.");

    const surface = await update("surfaces/guide.md", Array(41).fill("Use examples.").join("\n"));
    expect(surface.details.warnings).toHaveLength(1);
    expect(await readFile(path.join(worktree, ".proser", "surfaces", "guide.md"), "utf8")).toContain("Use examples.");
    await rm(path.join(worktree, ".proser", "surfaces"), { recursive: true });
    await symlink(root, path.join(worktree, ".proser", "surfaces"));
    expect((await update("surfaces/README.md", "Changed")).details.ok).toBe(false);
    expect(await readFile(path.join(root, "README.md"), "utf8")).toContain("Initial text.");
  });

  it("replaces coding-agent system prompt with conversational Editorial prompt, keeps coding_agent active, and dispatches Writer on demand", async () => {
    const repo = await makeTempRepo();
    const h = createHarness();

    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        if (req.role === "critic") {
          return { text: '{"status":"pass"}', toolCalls: [], stopReason: "stop" };
        }
        return {
          text: "# Demo\n\nUpdated via Pi Writer dispatch.\n",
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      defaultDoc: "README.md",
      llmOverride: fakeLlm,
    });

    const ctx = h.makeCtx(repo);

    for (const fn of h.handlers.get("session_start") ?? []) {
      await fn({}, ctx);
    }

    // Native tools remain active; edit and write are guarded by intent-guard to .proser/ plans & guides (and turn-scoped surgical doc edits)
    expect(h.getActiveTools()).toContain("read");
    expect(h.getActiveTools()).toContain("edit");
    expect(h.getActiveTools()).toContain("write");
    expect(h.getActiveTools()).toContain("bash");
    expect(h.getActiveTools()).toContain("list_docs");
    expect(h.getActiveTools()).toContain("read_doc");
    expect(h.getActiveTools()).toContain("doc_diff");
    expect(h.getActiveTools()).toContain("set_workspace");
    expect(h.getActiveTools()).toContain("draft_doc");
    expect(h.getActiveTools()).toContain("critique_doc");
    expect(h.getActiveTools()).toContain("coding_agent");
    expect(h.tools.has("proser_delegate_paseo")).toBe(false);

    // tool_call hook allows edit on .proser/ plans/guides, blocks target prose & protected .proser/ state
    const toolCallHandlers = h.handlers.get("tool_call") ?? [];
    expect(toolCallHandlers.length).toBeGreaterThan(0);
    expect(
      await toolCallHandlers[0]({ toolName: "edit", input: { path: ".proser/plans/readme.plan.md" } }, ctx),
    ).toBeUndefined();
    expect(
      await toolCallHandlers[0]({ toolName: "edit", input: { path: ".proser/TASTE.md" } }, ctx),
    ).toBeUndefined();
    expect(
      await toolCallHandlers[0]({ toolName: "edit", input: { path: "README.md" } }, ctx),
    ).toMatchObject({ block: true });
    expect(
      await toolCallHandlers[0]({ toolName: "edit", input: { path: ".proser/state/shadow-rubric.json" } }, ctx),
    ).toMatchObject({ block: true });
    const blockedProse = await toolCallHandlers[0](
      { toolName: "bash", input: { command: "echo hi > README.md" } },
      ctx,
    );
    expect(blockedProse?.block).toBe(true);
    expect(blockedProse?.reason).toContain("draft_doc");

    const beforeHandlers = h.handlers.get("before_agent_start") ?? [];
    expect(beforeHandlers.length).toBeGreaterThan(0);
    const beforeOut = await beforeHandlers[0]({ systemPrompt: "CODING AGENT PROMPT" }, ctx);
    expect(beforeOut.systemPrompt).toContain("editorial agent");
    expect(beforeOut.systemPrompt).toContain("PI_TASTE_TOKEN");
    expect(beforeOut.systemPrompt).toContain("Do NOT call `draft_doc`");
    expect(beforeOut.systemPrompt).not.toContain("CODING AGENT PROMPT");

    await h.commands.get("proser-paseo").handler("on", ctx);
    expect(h.getActiveTools()).toContain("coding_agent");

    const writerTool = h.tools.get("draft_doc");
    const writeRes = await writerTool.execute(
      "tc-1",
      { lifecycle: "fresh_doc", steer_prompt: "Rewrite intro cleanly." },
      undefined,
      undefined,
      ctx,
    );
    expect(writeRes.content[0].text).toContain("README.md");
    expect(await readFile(path.join(repo, "README.md"), "utf8")).toContain(
      "Updated via Pi Writer dispatch.",
    );
  });

  it("reviews a staged draft and publishes one isolated repair", async () => {
    const repo = await makeTempRepo();
    const h = createHarness();
    const target = path.join(repo, "README.md");
    const requests: LlmRequest[] = [];
    await writeFile(path.join(repo, ".proser/REVIEW.md"), "- Prefer concrete CLI terminology.");
    const forkCalls: Context[] = [];
    const model = { id: "editorial", provider: "openai-codex", api: "openai-responses" as const };
    const prefix = [
      { role: "system", content: "Pi scaffold", timestamp: 1, toolsAdded: [
        { name: "draft_doc", description: "Dispatch", parameters: {} },
      ] },
      { role: "user", content: [{ type: "text", text: "Approved direction." }], timestamp: 2 },
    ];
    const ctx = {
      ...h.makeCtx(repo),
      model,
      getSystemPrompt: () => "Exact Editorial prompt",
      modelRegistry: {
        find: () => undefined,
        streamSimple(_model: unknown, context: Context) {
          forkCalls.push(context);
          return { result: async () => ({
            stopReason: "stop",
            content: [{ type: "text", text: "# Demo\n\nA gateway to new horizons." }],
          }) };
        },
      },
    };
    await writeFile(path.join(repo, ".proser", "state", "shadow-rubric.json"), JSON.stringify([{
      id: "voice", title: "Voice", status: "active", evidenceCount: 3, confidence: 1,
      rule: "REVIEWER_ONLY_TOKEN", updatedAt: "2026-12-12",
    }]));
    registerProserPiExtension(h.fakePi, {
      defaultDoc: "README.md",
      llmOverride: {
        async complete(req) {
          requests.push(req);
          if (req.role === "lintScanner" || req.role === "lintModerator") {
            expect(await readFile(target, "utf8")).toBe("# Demo\n\nDemo is a CLI.\n");
            const tool = req.tools?.[0].name;
            const result = tool === "submit_compiled_review"
              ? { rules: [{ id: "voice", rule: "Prefer concrete CLI terminology", kind: "focused_scan" }] }
              : tool === "submit_lint_scan"
                ? { findings: [{ quote: "Demo is a CLI.", detail: "Name the command.", suggestion: "Try Demo." }, { quote: "# Demo", detail: "Review title.", suggestion: "Change title." }] }
                : { verdicts: [{ id: "1", verdict: "keep_advisory", suggestion: "Run Demo." }, { id: "2", verdict: "drop", dropReason: "Fine" }] };
            if (tool !== "submit_compiled_review") expect(JSON.stringify(req.messages)).toContain("Demo is a CLI.");
            return { text: JSON.stringify(result), toolCalls: [], stopReason: "stop" };
          }
          expect(await readFile(target, "utf8")).toContain("Initial text.");
          const text = req.role === "critic" ? JSON.stringify({
            pillars: { voice_anti_slop: 2 },
            lintWarnings: [
              { quote: "new horizons.", detail: "Stale wording.", suggestion: "Name the CLI." },
              { quote: "# Demo", detail: "Review the title.", suggestion: "Demo CLI" },
            ],
            findings: [{
              category: "voice", pillar: "voice_anti_slop", quote: "A gateway to new horizons.",
              detail: "The opening is abstract.", suggestion: "Name the CLI directly.",
            }],
          }) : (req.tools ?? []).some(t => t.name === "submit_draft_options") ? "# Demo\n\nA gateway to new horizons." : "# Demo\n\nDemo is a CLI.";
          return { text, toolCalls: [], stopReason: "stop" };
        },
      },
    });
    await h.handlers.get("context_with_system")![0]({ messages: prefix }, ctx);
    const drafted = await h.tools.get("draft_doc").execute("dispatch", {
      lifecycle: "fresh_doc", steer_prompt: "INITIAL_STEER_TOKEN", background: "FACT_BACKGROUND_TOKEN",
    }, undefined, undefined, ctx);
    expect(forkCalls).toHaveLength(1);
    expect(forkCalls[0].messages.slice(0, -1)).toEqual([
      { ...prefix[0], content: "Exact Editorial prompt" }, prefix[1],
    ]);
    expect(forkCalls[0].messages.at(-1)).toMatchObject({ role: "user" });
    expect(JSON.stringify(forkCalls[0])).not.toContain("REVIEWER_ONLY_TOKEN");
    expect(prefix).toHaveLength(2);
    expect(h.entries).toEqual([]);
    expect(requests.map((req) => req.role)).toEqual(["writer", "writer", "writer", "critic", "writer", "lintScanner", "lintScanner", "lintModerator"]);
    expect((requests[0].tools ?? []).map((t) => t.name)).toEqual([
      "read_doc",
      "exploration_agent",
      "submit_draft_options",
    ]);
    expect(requests[3].systemPrompt).toContain("REVIEWER_ONLY_TOKEN");
    expect(JSON.stringify(requests[3])).toContain("## Editorial direction for this pass");
    expect(JSON.stringify(requests[3])).toContain("INITIAL_STEER_TOKEN");
    const repair = JSON.stringify(requests[4]);
    expect(repair).toContain("Name the CLI directly.");
    expect(repair).toContain("FACT_BACKGROUND_TOKEN");
    expect(repair).not.toContain("REVIEWER_ONLY_TOKEN");
    expect(repair).not.toContain("INITIAL_STEER_TOKEN");
    expect(await readFile(target, "utf8")).toBe("# Demo\n\nDemo is a CLI.\n");
    expect(drafted.details.lintWarnings).toMatchObject([
      { quote: "Demo is a CLI.", suggestion: "Run Demo.", severity: "advisory" },
    ]);
    const review = JSON.parse(await readFile(path.join(repo, drafted.details.runDir, "review.json"), "utf8"));
    expect(review.postLint.findings).toEqual([drafted.details.lintWarnings[0]]);
    const linted = await h.tools.get("lint_doc").execute("lint", { doc: "README.md" }, undefined, undefined, ctx);
    expect(linted.details.findings).toEqual(review.postLint.findings);
    expect(await readFile(target, "utf8")).toBe("# Demo\n\nDemo is a CLI.\n");
  });

  it("allows Writer unlimited read_doc calls and caps exploration_agent at 3 calls, and skips redundant post-pairwise critic", async () => {
    const repo = await makeTempRepo();
    await writeFile(path.join(repo, "peer1.md"), "# Peer 1\n\nPEER_ONE_DETAIL.\n", "utf8");
    await writeFile(path.join(repo, "peer2.md"), "# Peer 2\n\nPEER_TWO_DETAIL.\n", "utf8");
    const config = await loadConfig(repo);
    config.subagents = { exploration: { type: "pi-ai" } };
    await saveConfig(repo, config);
    const h = createHarness();
    const calls: LlmRequest[] = [];
    let writerStep = 0;

    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      defaultDoc: "README.md",
      llmOverride: {
        async complete(req): Promise<LlmResponse> {
          calls.push(req);
          if (req.role === "researcher") {
            return { text: "**Verified fact.**", toolCalls: [], stopReason: "stop" };
          }
          if (req.role === "writer") {
            writerStep++;
            if (writerStep === 1) {
              return {
                text: "",
                toolCalls: [
                  { id: "r1", name: "read_doc", arguments: { path: "peer1.md" } },
                  { id: "r2", name: "read_doc", arguments: { path: "peer2.md" } },
                  { id: "i1", name: "exploration_agent", arguments: { prompt: "Q1" } },
                  { id: "i2", name: "exploration_agent", arguments: { prompt: "Q2" } },
                  { id: "i3", name: "exploration_agent", arguments: { prompt: "Q3" } },
                  { id: "i4", name: "exploration_agent", arguments: { prompt: "Q4 over cap" } },
                ],
                stopReason: "toolUse",
              };
            }
            return { text: "# Demo\n\nFresh grounded draft.\n", toolCalls: [], stopReason: "stop" };
          }
          // Pairwise review passes (2 parallel calls, zero extra single-draft critic call)
          return {
            text: "",
            toolCalls: [{
              id: "pw",
              name: "submit_pairwise_review",
              arguments: {
                winner: "B",
                scoresA: { altitude: 3, voice_anti_slop: 3, grounding: 3, concision: 3 },
                scoresB: { altitude: 4, voice_anti_slop: 4, grounding: 5, concision: 4 },
                rationale: "Draft B is grounded in real commands.",
                remainingDefects: [],
              },
            }],
            stopReason: "toolUse",
          };
        },
      },
    });

    const model = { id: "editorial", provider: "openai-codex", api: "openai-responses" as const };
    const ctx = {
      ...h.makeCtx(repo),
      model,
      getSystemPrompt: () => "Editorial",
      modelRegistry: {
        find: () => undefined,
        streamSimple: () => ({
          result: async () => ({
            stopReason: "stop" as const,
            content: [{ type: "text" as const, text: "# Demo\n\nFork draft." }],
          }),
        }),
      },
    };
    await h.handlers.get("context_with_system")![0]({
      messages: [
        { role: "system", content: "Editorial", timestamp: 1 },
        { role: "user", content: [{ type: "text", text: "Draft README." }], timestamp: 2 },
      ],
    }, ctx);

    await h.tools.get("draft_doc").execute("pw-run", {
      lifecycle: "fresh_doc",
      steer_prompt: "Write a grounded README.",
    }, undefined, undefined, ctx);

    // Second writer turn saw both peer docs and the 4th exploration_agent call hit the 3-call cap
    const writerFollowUp = calls.find((c) => c.role === "writer" && c.messages.some(m => m.role === "toolResult"))!;
    const toolResults = writerFollowUp.messages.filter((m) => m.role === "toolResult");
    expect(toolResults.some((m) => m.content.includes("PEER_ONE_DETAIL"))).toBe(true);
    expect(toolResults.some((m) => m.content.includes("PEER_TWO_DETAIL"))).toBe(true);
    expect(toolResults.filter((m) => m.toolName === "exploration_agent" && !m.isError).map((m) => m.content))
      .toEqual(Array(3).fill("**Verified fact.**"));
    expect(toolResults.filter((m) => m.toolName === "exploration_agent" && m.isError)).toHaveLength(1);

    // Exactly 2 critic calls (the forward + swapped pairwise passes); no redundant 3rd single-draft critic
    expect(calls.filter((c) => c.role === "critic")).toHaveLength(2);
  });

  it("generates multi-option contrasting candidates, scores and drops weak ones, truncates long previews inline, and switches via select_draft", async () => {
    const repo = await makeTempRepo();
    const h = createHarness();
    const target = path.join(repo, "README.md");
    const original = "# Demo\n\nOld opening.\n\n## Install\n\nKeep this exact section.\n";
    await writeFile(target, original);
    const model = { id: "editorial", provider: "openai-codex", api: "openai-responses" as const };

    const longBody = `${"Concrete CLI workflow detail. ".repeat(850)}\n`;
    const optionStrong = `# Demo\n\nWorkflow-first opening.\n\n${longBody}`;
    const optionRunnerUp = "# Demo\n\nArchitecture-first opening.\n\nCompact body.\n";
    const optionWeak = "# Demo\n\nIn today's fast-paced world of modern software.\n";

    registerProserPiExtension(h.fakePi, {
      defaultDoc: "README.md",
      llmOverride: {
        async complete(req) {
          if (req.role === "writer") {
            const hasMultiTool = (req.tools ?? []).some((t) => t.name === "submit_draft_options");
            if (hasMultiTool) {
              return {
                text: "",
                toolCalls: [{
                  id: "multi-1",
                  name: "submit_draft_options",
                  arguments: {
                    options: [String(req.messages[0].content).includes("Lead with reader payoff") ? { angle: "Workflow-first hook", markdown: optionStrong } : String(req.messages[0].content).includes("Lead with concrete mechanism") ? { angle: "Architecture-first hook", markdown: optionRunnerUp } : { angle: "Generic preamble", markdown: optionWeak }],
                  },
                }],
                stopReason: "toolUse",
              };
            }
            return { text: "# Demo\n\nIterative clean take.\n", toolCalls: [], stopReason: "stop" };
          }
          // Critic: handle both single-draft scoring (submit_review) and top-2 pairwise tie-break (submit_pairwise_review)
          const toolName = (req.tools ?? [])[0]?.name;
          const prompt = req.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
          if (toolName === "submit_review") {
            if (prompt.includes("Workflow-first opening")) {
              return {
                text: "",
                toolCalls: [{
                  id: "r1",
                  name: "submit_review",
                  arguments: {
                    status: "pass",
                    pillars: { altitude: 5, voice_anti_slop: 4, grounding: 5, concision: 4 },
                    summary: "Strong workflow-first opening.",
                    findings: [],
                  },
                }],
                stopReason: "toolUse",
              };
            }
            if (prompt.includes("Architecture-first opening")) {
              return {
                text: "",
                toolCalls: [{
                  id: "r2",
                  name: "submit_review",
                  arguments: {
                    status: "pass",
                    pillars: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                    summary: "Clear architecture framing.",
                    findings: [],
                  },
                }],
                stopReason: "toolUse",
              };
            }
            if (prompt.includes("fast-paced world")) {
              return {
                text: "",
                toolCalls: [{
                  id: "r3",
                  name: "submit_review",
                  arguments: {
                    status: "critique",
                    pillars: { altitude: 2, voice_anti_slop: 1, grounding: 2, concision: 2 },
                    summary: "Generic throat-clearing.",
                    findings: [{
                      category: "voice",
                      pillar: "voice_anti_slop",
                      quote: "In today's fast-paced world of modern software.",
                      detail: "Generic throat-clearing opener.",
                      suggestion: "Lead directly with what the tool does.",
                    }],
                  },
                }],
                stopReason: "toolUse",
              };
            }
            return {
              text: "",
              toolCalls: [{
                id: "r4",
                name: "submit_review",
                arguments: {
                  status: "pass",
                  pillars: { altitude: 3, voice_anti_slop: 3, grounding: 3, concision: 3 },
                  summary: "Solid baseline.",
                  findings: [],
                },
              }],
              stopReason: "toolUse",
            };
          }
          // Pairwise review on top 2 finalists (Workflow-first vs Architecture-first)
          const aIsWorkflow = prompt.indexOf("Workflow-first opening") < prompt.indexOf("Architecture-first opening");
          return {
            text: "",
            toolCalls: [{
              id: "pw",
              name: "submit_pairwise_review",
              arguments: {
                winner: aIsWorkflow ? "A" : "B",
                scoresA: aIsWorkflow
                  ? { altitude: 5, voice_anti_slop: 4, grounding: 5, concision: 4 }
                  : { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                scoresB: aIsWorkflow
                  ? { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 }
                  : { altitude: 5, voice_anti_slop: 4, grounding: 5, concision: 4 },
                rationale: "Workflow-first lands the reader's task faster.",
                remainingDefects: [],
              },
            }],
            stopReason: "toolUse",
          };
        },
      },
    });
    const ctx = {
      ...h.makeCtx(repo),
      model,
      getSystemPrompt: () => "Editorial agent",
      modelRegistry: {
        find: () => undefined,
        streamSimple: () => ({
          result: async () => ({
            stopReason: "stop" as const,
            content: [{ type: "text" as const, text: "# Demo\n\nContext draft." }],
          }),
        }),
      },
    };
    await h.handlers.get("context_with_system")![0]({
      messages: [{ role: "user", content: "Explore angles for README.", timestamp: 1 }],
    }, ctx);

    expect(h.tools.has("draft_variants")).toBe(false);
    expect(h.tools.has("select_draft")).toBe(true);

    const result = await h.tools.get("draft_doc").execute(
      "explore-run",
      { direction: "Introduce the CLI.", explore: true },
      undefined,
      undefined,
      ctx,
    );
    const reply = result.content[0].text;
    // Candidate 1 applied, top 3 inline previews shown, weak generic option dropped, long Candidate 1 truncated cleanly
    expect(reply).toContain("applied Candidate 1");
    expect(reply).toContain("1 weaker option(s) dropped");
    expect(reply).toContain("#### Candidate 1 [applied] - 4.5/5");
    expect(reply).toContain("Workflow-first opening.");
    expect(reply).toContain("truncated - read");
    expect(result.details.compareCommand).toBe(`proser compare ${result.details.runDir}`);
    expect(reply).toContain(result.details.compareCommand);
    expect(reply).toContain("#### Candidate 2 - 4.0/5");
    expect(reply).toContain("[1.1] Architecture-first opening.");
    expect(reply).not.toContain("fast-paced world");
    expect(reply).not.toMatch(/\bfork\b/i);
    expect(await readFile(target, "utf8")).toContain("Workflow-first opening.");

    // Switch to Candidate 2 via select_draft
    const switched = await h.tools.get("select_draft").execute(
      "sel-2",
      { doc: "README.md", run_dir: result.details.runDir, candidate: 2, reason: "Prefer architecture hook" },
      undefined,
      undefined,
      ctx,
    );
    expect(switched.details.status).toBe("ok");
    expect(switched.details.selectedCandidate).toBe(2);
    expect(await readFile(target, "utf8")).toContain("Architecture-first opening.");

    const reviewJson = JSON.parse(
      await readFile(path.join(repo, result.details.runDir, "review.json"), "utf8"),
    );
    expect(reviewJson.selectedOverride).toMatchObject({
      candidate: 2,
      reason: "Prefer architecture hook",
    });
    expect(reviewJson.eliminated).toHaveLength(1);

    const assembled = await h.tools.get("assemble_draft").execute(
      "assemble", { doc: "README.md", run_dir: result.details.runDir,
        base: "candidate-2", ops: [{ op: "replace", target: "1.1", with_text: "Combined opening." }] },
      undefined, undefined, ctx,
    );
    expect(assembled.details.assembledOverride).toMatchObject({ base: "candidate-2" });
    expect(await readFile(target, "utf8")).toContain("Combined opening.\n\nCompact body.");

    const numbered = await h.tools.get("read_doc").execute("numbered", { doc: "README.md", numbered: true }, undefined, undefined, ctx);
    expect(numbered.content[0].text).toContain("[1.1] Combined opening.");
    const picked = await h.tools.get("assemble_draft").execute("pick", {
      doc: "README.md", run_dir: result.details.runDir, pick: ["2:1.0", "current:1.1", "2:1.2"],
    }, undefined, undefined, ctx);
    expect(picked.details.assembledOverride.pick).toEqual(["2:1.0", "current:1.1", "2:1.2"]);
    expect(await readFile(target, "utf8")).toBe("# Demo\n\nCombined opening.\n\nCompact body.\n");

    const scoped = await h.tools.get("draft_doc").execute("block", { direction: "Revise the opening.", block: "1.1" }, undefined, undefined, ctx);
    expect(scoped.details.runDir).toBeTruthy();
    expect(scoped.content[0].text).toContain("[2.1] Context draft.");
    expect(scoped.content[0].text).not.toContain("[1.2] Compact body.");
    const scopedReview = JSON.parse(await readFile(path.join(repo, scoped.details.runDir, "review.json"), "utf8"));
    expect(scopedReview.block).toBe("1.1");
    const scopedText = await readFile(target, "utf8");
    expect(scopedText.startsWith("# Demo\n\n")).toBe(true);
    expect(scopedText.endsWith("\n\nCompact body.\n")).toBe(true);

  });

  it("feeds every saved blind round to Editorial and the Coach once, with verdicts and verbatim feedback", async () => {
    const repo = await makeTempRepo();
    const runDir = ".proser/state/runs/readme/2026-12-14-review";
    await mkdir(path.join(repo, runDir), { recursive: true });
    const ranked = [1, 2, 3].map((rank) => ({ rank, file: `candidate-${rank}.md`, model: "mock", source: "writer", average: 4, angle: null }));
    await writeFile(path.join(repo, runDir, "review.json"), JSON.stringify({ target: "README.md", ranked, appliedCandidate: 1 }));
    await writeFile(path.join(repo, runDir, ranked[0].file), "# The winning opening");
    await writeFile(path.join(repo, runDir, ranked[1].file), "# The losing opening");
    await writeFile(path.join(repo, runDir, ranked[2].file), "# The challenger");
    const { saveHumanReviewRound } = await import("../src/workspace/human-review.js");
    const feedback = "The first lands.\n  Keep that pacing.";
    await saveHumanReviewRound({
      repoRoot: repo, runDir, winner: "B",
      blindMapping: { A: ranked[1], B: ranked[0] }, feedback,
      annotations: [{ id: "opening", option: "B", startLine: 1, endLine: 1, quote: "", note: "Keep this hook." }],
    });
    const followUpFeedback = "The challenger lands.\n  Keep the cadence.";
    await saveHumanReviewRound({
      repoRoot: repo, runDir, winner: "A", followUp: true,
      blindMapping: { A: ranked[2], B: ranked[0] }, feedback: followUpFeedback,
      annotations: [{ id: "challenge", option: "A", startLine: 1, endLine: 1, quote: "", note: "Keep this cadence." }],
    });
    const expectReview = (input: string) => {
      expect(input).toContain(feedback);
      expect(input).toContain("Candidate 1 beat Candidate 2");
      expect(input).toContain("Option B (Candidate 1) lines 1–1\nQuote:\n# The winning opening\nNote:\nKeep this hook.");
      expect(input).toContain(followUpFeedback);
      expect(input).toContain("Candidate 3 beat Candidate 1");
      expect(input).toContain("Option A (Candidate 3) lines 1–1\nQuote:\n# The challenger\nNote:\nKeep this cadence.");
    };
    const h = createHarness();
    const complete = vi.fn(async (request: LlmRequest) => {
      const input = request.messages[0].content;
      expectReview(input);
      expect(input).toContain("Round 1 · Option B (Candidate 1)\n# The winning opening");
      expect(input).toContain("Round 1 · Option A (Candidate 2)\n# The losing opening");
      expect(input).toContain("Round 2 · Option A (Candidate 3)\n# The challenger");
      return { text: '{"mutations":[]}', toolCalls: [], stopReason: "stop" };
    });
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo, llmOverride: { complete } });
    const ctx = h.makeCtx(repo);
    const hook = h.handlers.get("before_agent_start")![0];
    const next = await hook({ prompt: "" }, ctx);
    expectReview(next.message.content);
    expect((await hook({ prompt: "" }, ctx)).message).toBeUndefined();
    expect(complete).toHaveBeenCalledTimes(1);
    const log = JSON.parse((await readFile(path.join(repo, ".proser/state/coach-log.jsonl"), "utf8")).trim());
    expect(log).toMatchObject({ trigger: "human_review", rounds: [{ feedback }, { feedback: followUpFeedback }] });
  });

  it("starts workspace-wide with no upfront doc, discovers all docs via list_docs, and coordinates multi-doc Writer sessions independently", async () => {
    const repo = await makeTempRepo({ registerReadme: false });
    await mkdir(path.join(repo, "docs"), { recursive: true });
    await mkdir(path.join(repo, ".proser", "surfaces"), { recursive: true });
    await writeFile(
      path.join(repo, "docs", "getting-started.md"),
      "# Getting Started\n\nOld quickstart.\n",
      "utf8",
    );
    await writeFile(
      path.join(repo, "docs", "deployment.md"),
      "# Deployment\n\nOld deployment.\n",
      "utf8",
    );
    await writeFile(
      path.join(repo, ".proser", "surfaces", "readme.md"),
      "SURFACE_README_TOKEN: crisp overview.",
      "utf8",
    );
    await writeFile(
      path.join(repo, ".proser", "surfaces", "quickstart.md"),
      "SURFACE_QUICKSTART_TOKEN: first working run.",
      "utf8",
    );

    const writerRequests: LlmRequest[] = [];
    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        writerRequests.push(req);
        if (req.role === "critic") {
          return { text: '{"status":"pass"}', toolCalls: [], stopReason: "stop" };
        }
        if (req.role === "researcher") {
          return { text: "**Port 8080** is the default.", toolCalls: [], stopReason: "stop" };
        }
        if (req.systemPrompt.includes("SURFACE_QUICKSTART_TOKEN")) {
          return {
            text: "# Getting Started\n\nFresh quickstart draft.\n",
            toolCalls: [],
            stopReason: "stop",
          };
        }
        return {
          text: "# Demo\n\nFresh readme draft.\n",
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const config = await loadConfig(repo);
    config.subagents = { exploration: { type: "pi-ai" } };
    await saveConfig(repo, config);
    const h = createHarness();
    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      llmOverride: fakeLlm,
    });
    const ctx = h.makeCtx(repo);

    for (const fn of h.handlers.get("session_start") ?? []) {
      await fn({}, ctx);
    }
    expect(h.statuses.at(-1)).toContain("multi-doc");
    expect(h.statuses.at(-1)).not.toContain("README.md");

    const beforeOut = await (h.handlers.get("before_agent_start") ?? [])[0](
      { systemPrompt: "CODING AGENT PROMPT" },
      ctx,
    );
    expect(beforeOut.systemPrompt).toContain("list_docs");
    expect(beforeOut.message.content).toContain("README.md");
    expect(beforeOut.message.content).toContain("docs/getting-started.md");
    expect(beforeOut.message.content).toContain("docs/deployment.md");
    expect(beforeOut.systemPrompt).not.toContain('collaborating directly with the author on "README.md"');

    // list_docs returns all workspace markdown docs and excludes Proser guidance files like TASTE.md
    const listRes = await h.tools.get("list_docs").execute("tc-list", { format: "json" }, undefined, undefined, ctx);
    const listedDocs = listRes.details?.docs as Array<{ path: string; surface: string }>;
    expect(listedDocs.map((d) => d.path)).toEqual([
      "README.md",
      "docs/deployment.md",
      "docs/getting-started.md",
    ]);
    expect(listedDocs.find((d) => d.path === "docs/getting-started.md")?.surface).toBe("quickstart");
    expect(listedDocs.find((d) => d.path === "README.md")?.surface).toBe("readme");

    // Calling a doc-scoped tool without doc when unfocused returns guidance instead of silently hitting README.md
    const unfocusedRead = await h.tools.get("read_doc").execute("tc-no-doc", {}, undefined, undefined, ctx);
    expect(unfocusedRead.content[0].text).toContain("Specify `doc`");
    expect(unfocusedRead.content[0].text).toContain("docs/getting-started.md");

    // Workspace-wide code investigation works without specifying a doc
    const invRes = await h.tools.get("exploration_agent").execute(
      "tc-inv",
      { prompt: "What ports does the server listen on?" },
      undefined,
      undefined,
      ctx,
    );
    expect(invRes.content[0].text).toContain("Port 8080");

    // Dispatch Writer for two different docs in the same conversation
    await h.tools.get("draft_doc").execute(
      "tc-w1",
      {
        doc: "docs/getting-started.md",
        lifecycle: "fresh_doc",
        steer_prompt: "Write a crisp quickstart.",
      },
      undefined,
      undefined,
      ctx,
    );
    await h.tools.get("draft_doc").execute(
      "tc-w2",
      {
        doc: "README.md",
        lifecycle: "fresh_doc",
        steer_prompt: "Write a crisp overview.",
      },
      undefined,
      undefined,
      ctx,
    );

    expect(await readFile(path.join(repo, "docs", "getting-started.md"), "utf8")).toContain(
      "Fresh quickstart draft.",
    );
    expect(await readFile(path.join(repo, "README.md"), "utf8")).toContain("Fresh readme draft.");

    const state = await loadState(repo);
    expect(state.docs["docs-getting-started"]?.writerTurnCount).toBe(1);
    expect(state.docs["readme"]?.writerTurnCount).toBe(1);
    expect(
      writerRequests.some((r) => r.role === "writer" && r.systemPrompt.includes("SURFACE_QUICKSTART_TOKEN")),
    ).toBe(true);
    expect(
      writerRequests.some((r) => r.role === "writer" && r.systemPrompt.includes("SURFACE_README_TOKEN")),
    ).toBe(true);
  });

  it("runs coding and exploration through standalone Pi when Paseo is off", async () => {
    const repo = await makeTempRepo();
    const h = createHarness();
    const calls: string[][] = [];
    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo, enablePaseo: false,
      async execOverride(command, args, { cwd }) {
        expect(cwd).toBe(repo);
        if (command === "git") return { stdout: "feat/docs", stderr: "" };
        expect(command).toBe("pi");
        calls.push(args);
        const text = args.includes("--tools") ? "**Facts** from the checkout." : "**Tests passed.**";
        return { stdout: JSON.stringify({ lastMessage: { role: "assistant", content: [{ type: "text", text }] } }), stderr: "" };
      },
    });
    const ctx = h.makeCtx(repo);
    await h.handlers.get("session_start")![0]({}, ctx);
    const turn = await h.handlers.get("before_agent_start")![0]({}, ctx);
    expect(turn.message.content).toContain("codingAgentBackend: pi");
    expect(h.getActiveTools()).toEqual(expect.arrayContaining(["coding_agent", "exploration_agent"]));
    const coding = h.tools.get("coding_agent");
    const write = await coding.execute("code", {
      task: "Run the tests.", doc: "README.md", provider: "anthropic", model: "sonnet", thinking: "high",
    }, undefined, undefined, ctx);
    expect(write).toMatchObject({
      content: [{ type: "text", text: "**Tests passed.**" }],
      details: { backend: "pi", access: "write", docSlug: "readme" },
    });
    expect(calls[0]).toEqual(expect.arrayContaining(["--provider", "anthropic", "--model", "sonnet", "--thinking", "high"]));
    expect(calls[0]).not.toContain("--tools");

    const read = await coding.execute("readonly", { task: "Read package.json.", read_only: true }, undefined, undefined, ctx);
    expect(read.details).toMatchObject({ access: "read_only" });
    const prompt = "Map the startup path.\nWhich settings does it read?";
    const explore = await h.tools.get("exploration_agent").execute("explore", { prompt }, undefined, undefined, ctx);
    expect(explore.content[0].text).toBe("**Facts** from the checkout.");
    expect(explore.details.factCard.question).toBe(prompt);
    expect(calls.slice(1).map((args) => args[args.indexOf("--tools") + 1])).toEqual(["read,grep,find,ls", "read,grep,find,ls"]);
    const blocked = await coding.execute("self", { task: "Run the tests.", provider: "proser" }, undefined, undefined, ctx);
    expect(blocked.content[0].text).toContain("delegate to itself");
    expect(calls).toHaveLength(3);
  });

  it("exposes read-only markdown git diff and interactive read_only/write Paseo delegation", async () => {
    const repo = await makeTempRepo();
    const config = await loadConfig(repo);
    config.subagents = {
      type: "pi",
      host: "paseo.example",
      coding: { thinking: "high" },
      exploration: { thinking: "low" },
    };
    await saveConfig(repo, config);
    const calls: Array<{ command: string; args: string[] }> = [];

    const fakeExec = async (command: string, args: string[]) => {
      calls.push({ command, args });
      if (command === "git" && args[0] === "rev-parse") {
        return { stdout: "feat/docs-refresh\n", stderr: "" };
      }
      if (command === "git" && args[0] === "status") {
        return { stdout: " M README.md\n M src/index.ts\n", stderr: "" };
      }
      if (command === "git" && args[0] === "diff") {
        return { stdout: "diff --git a/README.md b/README.md\n-Old\n+New\n", stderr: "" };
      }
      if (command === "paseo" && args[0] === "provider") {
        return { stdout: JSON.stringify([{ provider: "codex", enabled: "Enabled" }]), stderr: "" };
      }
      if (command === "paseo") {
        if (args.at(-1)?.includes("Check default port")) {
          return { stdout: "**Listens on 8080.**", stderr: "" };
        }
        return {
          stdout: "Committed README.md as abc1234 on feat/docs-refresh.",
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };

    const h = createHarness();
    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      enablePaseo: true,
      execOverride: fakeExec,
    });
    const ctx = h.makeCtx(repo);

    for (const fn of h.handlers.get("session_start") ?? []) {
      await fn({}, ctx);
    }
    const beforeOut = await (h.handlers.get("before_agent_start") ?? [])[0](
      { systemPrompt: "" },
      ctx,
    );
    expect(beforeOut.systemPrompt).toContain("doc_diff");
    expect(beforeOut.systemPrompt).toContain("coding_agent");
    expect(beforeOut.systemPrompt).not.toContain("proser_delegate_paseo");

    // Read-only git diff scopes to markdown docs
    const diffRes = await h.tools.get("doc_diff").execute(
      "tc-diff",
      {},
      undefined,
      undefined,
      ctx,
    );
    expect(diffRes.content[0].text).toContain(`[workspace: ${repo} @ feat/docs-refresh]`);
    expect(diffRes.content[0].text).toContain("+New");
    const diffCall = calls.find((c) => c.command === "git" && c.args[0] === "diff");
    expect(diffCall?.args).toContain("*.md");

    // Non-markdown path is rejected to keep raw source diffs out of Editorial context
    const nonMdDiff = await h.tools.get("doc_diff").execute(
      "tc-diff-src",
      { doc: "src/index.ts" },
      undefined,
      undefined,
      ctx,
    );
    expect(nonMdDiff.content[0].text).toContain("markdown");

    // The runtime override selects Paseo for exploration and coding.
    const roRes = await h.tools.get("exploration_agent").execute(
      "tc-ro",
      { prompt: "Check default port" },
      undefined,
      undefined,
      ctx,
    );
    expect(roRes.content[0].text).toBe("**Listens on 8080.**");
    const roCall = calls.find((c) => c.command === "paseo" && c.args[0] === "run");
    expect(roCall?.args).toEqual(expect.arrayContaining(["--host", "paseo.example", "--thinking", "low"]));
    expect(roCall?.args).not.toContain("--output-schema");
    expect(roCall?.args.at(-1)).toContain("Do not edit, create, or delete files");

    // Repository task delegation omits --output-schema and runs write/git tasks without exposing Paseo params
    const writeRes = await h.tools.get("coding_agent").execute(
      "tc-write",
      { task: "Commit README.md on the current branch" },
      undefined,
      undefined,
      ctx,
    );
    expect(writeRes.content[0].text).toContain("Committed README.md as abc1234");
    const writeCall = calls.filter((c) => c.command === "paseo").at(-1);
    expect(writeCall?.args).toEqual(expect.arrayContaining(["--host", "paseo.example", "--thinking", "high"]));
    expect(writeCall?.args).not.toContain("--output-schema");
    expect(writeCall?.args.at(-1)).toContain("Commit README.md on the current branch");
    expect(writeCall?.args.at(-1)).not.toContain("Do not edit, create, or delete files");
  });

  it("respects scan.include/exclude and .mdx files in list_docs, before_agent_start, and doc_diff", async () => {
    const repo = await makeTempRepo({ registerReadme: false });
    await mkdir(path.join(repo, "site", "docs"), { recursive: true });
    await mkdir(path.join(repo, "docs", "internal"), { recursive: true });
    await writeFile(path.join(repo, "site", "docs", "intro.md"), "# Intro\n", "utf8");
    await writeFile(path.join(repo, "site", "docs", "mapping.mdx"), "# Mapping\n", "utf8");
    await writeFile(path.join(repo, "site", "docs", "AGENTS.md"), "# Agents\n", "utf8");
    await writeFile(path.join(repo, "docs", "internal", "secret.md"), "# Secret\n", "utf8");

    const cfg = await loadConfig(repo);
    cfg.scan = {
      include: ["site/docs"],
      exclude: ["**/AGENTS.md"],
    };
    await saveConfig(repo, cfg);

    const diffCalls: string[][] = [];
    const fakeExec = async (command: string, args: string[]) => {
      if (command === "git" && args[0] === "rev-parse") return { stdout: "main\n", stderr: "" };
      if (command === "git" && args[0] === "status") return { stdout: "", stderr: "" };
      if (command === "git" && args[0] === "diff") {
        diffCalls.push(args);
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const h = createHarness();
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo, execOverride: fakeExec });
    const ctx = h.makeCtx(repo);

    const beforeOut = await (h.handlers.get("before_agent_start") ?? [])[0](
      { systemPrompt: "" },
      ctx,
    );
    expect(beforeOut.message.content).toContain("site/docs/intro.md");
    expect(beforeOut.message.content).toContain("site/docs/mapping.mdx");
    expect(beforeOut.message.content).not.toContain("docs/internal/secret.md");
    expect(beforeOut.message.content).not.toContain("site/docs/AGENTS.md");

    const listRes = await h.tools
      .get("list_docs")
      .execute("tc-list", { format: "json" }, undefined, undefined, ctx);
    const listedDocs = listRes.details?.docs as Array<{ path: string }>;
    expect(listedDocs.map((d) => d.path)).toEqual(["site/docs/intro.md", "site/docs/mapping.mdx"]);

    await h.tools.get("doc_diff").execute("tc-diff", {}, undefined, undefined, ctx);
    expect(diffCalls[0]).toContain("*.md");
    expect(diffCalls[0]).toContain("*.mdx");
  });

  it("supports switching workspace worktree, advertises available Pi models, honors per-call model overrides, and blocks self-delegation", async () => {
    const rootRepo = await makeTempRepo();
    const worktreeDir = path.join(rootRepo, ".claude", "worktrees", "feat-docs");
    await mkdir(worktreeDir, { recursive: true });
    await initWorkspace(worktreeDir, {
      targetDoc: "README.md",
      surface: "readme",
      provider: "google-ai-ultra",
      model: "gemini-4-hydrogen",
    });
    await writeFile(path.join(worktreeDir, "README.md"), "# Worktree Doc\n\nOld body.\n", "utf8");

    const llmCalls: LlmRequest[] = [];
    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        llmCalls.push(req);
        if (req.role === "critic") {
          return {
            text: JSON.stringify({ status: "pass", summary: "Clean.", findings: [] }),
            toolCalls: [],
            stopReason: "stop",
          };
        }
        return {
          text: "# Worktree Doc\n\nUpdated in worktree.\n",
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const paseoCalls: string[][] = [];
    const fakeExec = async (command: string, args: string[]) => {
      if (command === "paseo") {
        paseoCalls.push(args);
        return { stdout: "Done.", stderr: "" };
      }
      if (command === "git" && args[0] === "rev-parse") {
        return { stdout: "feat/docs\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const h = createHarness();
    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: rootRepo,
      enablePaseo: true,
      llmOverride: fakeLlm,
      execOverride: fakeExec,
    });

    const ctx = {
      ...h.makeCtx(rootRepo),
      model: {
        id: "gemini-4-hydrogen",
        provider: "google-ai-ultra",
        api: "google-generative-ai" as const,
        reasoning: true,
      },
      modelRegistry: {
        find(provider: string, modelId: string) {
          if (provider === "google-ai-ultra") {
            return {
              id: modelId,
              provider,
              api: "google-generative-ai" as const,
              reasoning: true,
            };
          }
          return undefined;
        },
        getAvailable() {
          return [
            {
              id: "gemini-4-hydrogen",
              provider: "google-ai-ultra",
              api: "google-generative-ai" as const,
              reasoning: true,
            },
            {
              id: "gemini-4-neon",
              provider: "google-ai-ultra",
              api: "google-generative-ai" as const,
              reasoning: true,
            },
          ];
        },
        streamSimple() {
          throw new Error("not used with llmOverride");
        },
      },
    };

    const beforeOut = await (h.handlers.get("before_agent_start") ?? [])[0](
      { systemPrompt: "" },
      ctx,
    );
    expect(beforeOut.systemPrompt).toContain("set_workspace");
    expect(beforeOut.message.content).toContain("google-ai-ultra/gemini-4-hydrogen");
    expect(beforeOut.message.content).toContain("google-ai-ultra/gemini-4-neon");
    expect(beforeOut.systemPrompt).toContain("exploration_agent");
    expect(beforeOut.systemPrompt).not.toContain("AGENTS.md");
    expect(beforeOut.systemPrompt).not.toMatch(/\bSTE\b/);

    // Rejects nonexistent workspace path
    const badSwitch = await h.tools.get("set_workspace").execute(
      "tc-ws-bad",
      { path: ".claude/worktrees/does-not-exist" },
      undefined,
      undefined,
      ctx,
    );
    expect(badSwitch.content[0].text).toContain("Directory not found");

    // Switches into the worktree and writes there (not rootRepo)
    await h.commands.get("proser-paseo").handler("off", ctx);
    const okSwitch = await h.tools.get("set_workspace").execute(
      "tc-ws-ok",
      { path: ".claude/worktrees/feat-docs" },
      undefined,
      undefined,
      ctx,
    );
    expect(okSwitch.content[0].text).toContain("feat-docs");

    h.entries.push({
      type: "message",
      message: { role: "toolResult", toolName: "set_workspace", details: okSwitch.details },
    });
    await h.handlers.get("session_start")![0]({}, ctx);
    expect(h.getActiveTools()).toContain("coding_agent");

    await h.commands.get("proser-doc").handler("README.md", ctx);
    const reloaded = createHarness();
    registerProserPiExtension(reloaded.fakePi, {
      defaultRepoRoot: rootRepo,
      enablePaseo: true,
      llmOverride: fakeLlm,
      execOverride: fakeExec,
    });
    await reloaded.handlers.get("session_start")![0]({}, ctx);
    expect(reloaded.getActiveTools()).toContain("coding_agent");
    const prompt = await reloaded.handlers.get("before_agent_start")![0]({}, ctx);
    expect(prompt.message.content).toContain(`Native Pi tools run from ${rootRepo}`);
    const brief = await reloaded.tools.get("write_plan").execute(
      "brief", { content: "Lead with the reader's task." }, undefined, undefined, ctx,
    );
    expect(brief.content[0].text).toContain(`[workspace: ${worktreeDir} @ feat/docs]`);
    await expect(readFile(path.join(rootRepo, ".proser", "plans", "readme.plan.md")))
      .rejects.toMatchObject({ code: "ENOENT" });
    const writer = await reloaded.tools.get("draft_doc").execute(
      "tc-w-override",
      {
        lifecycle: "fresh_doc",
        steer_prompt: "Tighten the opening.",
        model: "google-ai-ultra/gemini-4-neon",
        reasoning: "medium",
      },
      undefined,
      undefined,
      ctx,
    );
    expect(writer.content[0].text).toContain(`[workspace: ${worktreeDir} @ feat/docs]`);
    expect(writer.content[0].text).toContain(path.join(worktreeDir, "README.md"));
    expect(writer.content[0].text).toContain("Candidate 1 [applied]");

    expect(await readFile(path.join(worktreeDir, "README.md"), "utf8")).toContain(
      "Updated in worktree.",
    );
    expect(await readFile(path.join(rootRepo, "README.md"), "utf8")).toContain("Initial text.");
    const writerReq = llmCalls.find((c) => c.role === "writer");
    expect(writerReq?.provider).toBe("google-ai-ultra");
    expect(writerReq?.model).toBe("gemini-4-neon");
    expect(writerReq?.reasoning).toBe("medium");

    // Per-call override on critique_doc
    await h.tools.get("critique_doc").execute(
      "tc-c-override",
      {
        doc: "README.md",
        provider: "google-ai-ultra",
        model: "gemini-4-neon",
        reasoning: "high",
      },
      undefined,
      undefined,
      ctx,
    );
    const criticReq = llmCalls.filter((c) => c.role === "critic").at(-1);
    expect(criticReq?.provider).toBe("google-ai-ultra");
    expect(criticReq?.model).toBe("gemini-4-neon");
    expect(criticReq?.reasoning).toBe("high");

    // Repository task delegation reads configured Paseo settings and refuses self-delegation to proser
    const cfgSelf = await loadConfig(worktreeDir);
    cfgSelf.subagents = { type: "paseo", provider: "proser" };
    await h.commands.get("proser-paseo").handler("on", ctx);
    await saveConfig(worktreeDir, cfgSelf);
    const selfDelegate = await h.tools.get("coding_agent").execute(
      "tc-self",
      { task: "Check git status" },
      undefined,
      undefined,
      ctx,
    );
    expect(selfDelegate.content[0].text).toContain("coding provider");

    cfgSelf.subagents = { type: "paseo", provider: "codex", model: "gpt-5.4", thinking: "high" };
    await saveConfig(worktreeDir, cfgSelf);
    await h.tools.get("coding_agent").execute(
      "tc-paseo-model",
      { task: "Commit docs" },
      undefined,
      undefined,
      ctx,
    );
    const lastPaseo = paseoCalls.at(-1) ?? [];
    expect(lastPaseo).toContain("--provider");
    expect(lastPaseo).toContain("codex");
    expect(lastPaseo).toContain("--model");
    expect(lastPaseo).toContain("gpt-5.4");
    expect(lastPaseo).toContain("--thinking");
    expect(lastPaseo).toContain("high");
  });

  it("saves a neutral ordinary compaction handoff and cancels if the model returns no content", async () => {
    const repo = await makeTempRepo();
    await mkdir(path.join(repo, ".proser", "plans"), { recursive: true });
    await writeFile(
      path.join(repo, ".proser", "plans", "readme.plan.md"),
      "## Locked invariants\n- Audience: platform engineers\n- Keep `proser pi` command intact\n",
      "utf8",
    );
    await writeFile(
      path.join(repo, ".proser", "state", "shadow-rubric.md"),
      "- Axis: tone (too dry <-> too essayistic); sweet spot: direct peer voice.\n",
      "utf8",
    );

    const llmCalls: LlmRequest[] = [];
    let emptyResponse = false;
    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        llmCalls.push(req);
        return {
          text: emptyResponse ? "" : [
            "## 1. Locked user invariants & settled product truths",
            "- Audience: platform engineers.",
            "- Keep `proser pi` command intact.",
            "",
            "## 2. Traps & dead ends from prior thread",
            "- Oscillated between long essay intros and staccato bullets.",
            "",
            "## 3. Current document state & immediate next move",
            "- Target document: `README.md`",
            "- Editorial brief: `.proser/plans/readme.plan.md`",
            "- Next move: dispatch a fresh Writer pass with a crisp lead.",
          ].join("\n"),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const h = createHarness();
    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      defaultDoc: "README.md",
      llmOverride: fakeLlm,
    });
    const ctx = h.makeCtx(repo);

    const compactHandlers = h.handlers.get("session_before_compact") ?? [];
    expect(compactHandlers.length).toBeGreaterThan(0);

    const compactResult = await compactHandlers[0](
      {
        reason: "threshold",
        preparation: {
          firstKeptEntryId: "entry-9",
          tokensBefore: 84_200,
          messagesToSummarize: [
            { role: "user", content: "Audience is platform engineers. Keep `proser pi`." },
            { role: "assistant", content: "Locked those invariants." },
            { role: "user", content: "Too essayistic, then too choppy. Let's reset." },
          ],
        },
      },
      ctx,
    );

    expect(llmCalls).toHaveLength(1);
    expect(llmCalls[0].tools).toEqual([]);
    expect(llmCalls[0].messages[0].content).toContain("too dry <-> too essayistic");
    expect(llmCalls[0].messages[0].content).toContain("Audience: platform engineers");

    expect(compactResult?.compaction?.firstKeptEntryId).toBe("entry-9");
    expect(compactResult?.compaction?.tokensBefore).toBe(84_200);
    expect(compactResult?.compaction?.summary).toContain("## 1. Locked user invariants & settled product truths");
    expect(compactResult?.compaction?.summary).toContain("Keep `proser pi` command intact.");
    expect(compactResult?.compaction?.details?.source).toBe("proser-recalibrator");
    expect(compactResult?.compaction?.details?.mode).toBe("neutral");

    const handoffPath = compactResult?.compaction?.details?.handoffPath as string;
    expect(handoffPath).toContain(path.join(repo, ".proser", "state", "handoffs", "readme-"));
    const saved = await readFile(handoffPath, "utf8");
    expect(saved.trim()).toBe(compactResult.compaction.summary.trim());
    emptyResponse = true;
    expect(await compactHandlers[0]({}, ctx)).toEqual({ cancel: true });
    expect(h.notices.at(-1)).toMatch(/no usable handoff.*compaction cancelled/i);
  });

  it("supports explicit recalibration modes and keeps automatic compaction suggestions in the UI", async () => {
    const repo = await makeTempRepo();
    const llmCalls: LlmRequest[] = [];
    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        llmCalls.push(req);
        return {
          text: [
            "## 1. Locked user invariants & settled product truths",
            "- Preserve settled structure.",
            "",
            "## 2. Traps & dead ends from prior thread",
            "- Prior thread looped on opening cadence.",
            "",
            "## 3. Current document state & immediate next move",
            "- Target document: `README.md`",
            "- Next move: tighten opening.",
          ].join("\n"),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const h = createHarness();
    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      defaultDoc: "README.md",
      llmOverride: fakeLlm,
    });

    // 1) /proser-recalibrate with ctx.compact triggers compaction and passes neutral mode + note into session_before_compact
    const compactCalls: Array<{ customInstructions?: string }> = [];
    const ctxWithCompact = {
      ...h.makeCtx(repo),
      compact(opts?: { customInstructions?: string; onComplete?: () => void }) {
        compactCalls.push({ customInstructions: opts?.customInstructions });
      },
    };

    await h.commands.get("proser-recalibrate").handler("--neutral tighten the opening", ctxWithCompact);
    expect(compactCalls).toHaveLength(1);
    expect(compactCalls[0].customInstructions).toBe("tighten the opening");

    const compactOut = await h.handlers.get("session_before_compact")![0](
      {
        reason: "manual",
        customInstructions: compactCalls[0].customInstructions,
        preparation: {
          firstKeptEntryId: "entry-3",
          tokensBefore: 40_000,
          messagesToSummarize: [{ role: "user", content: "Let's tighten the opening." }],
        },
      },
      ctxWithCompact,
    );
    expect(compactOut?.compaction?.details?.mode).toBe("neutral");
    expect(llmCalls.at(-1)?.systemPrompt).toMatch(/NEUTRAL/i);
    expect(llmCalls.at(-1)?.messages[0].content).toContain("tighten the opening");

    // 2) /proser-recalibrate without ctx.compact distills and saves handoff directly
    h.entries.push({
      type: "message",
      message: { role: "user", content: "Keep the CLI example above the fold." },
    });
    const directCtx = h.makeCtx(repo);
    await h.commands.get("proser-recalibrate").handler("keep CLI example", directCtx);
    expect(llmCalls.at(-1)?.systemPrompt).toMatch(/DIAGNOSTIC/i);
    expect(h.notices.some((n) => n.includes(".proser/state/handoffs/readme-"))).toBe(true);

    await h.commands.get("proser-recalibrate").handler("", ctxWithCompact);
    const diagnostic = await h.handlers.get("session_before_compact")![0]({}, ctxWithCompact);
    expect(diagnostic?.compaction?.details?.mode).toBe("diagnostic");

    const state = await loadState(repo);
    state.docs.readme = {
      target: "README.md",
      lastCompiledHash: "abc",
      lastCompiledAt: new Date().toISOString(),
      writerTurnCount: 3,
      consecutiveTonalRevisions: 2,
    };
    await saveState(repo, state);
    const beforeTurn = h.handlers.get("before_agent_start")![0];
    const noticeCount = h.notices.length;
    const low = await beforeTurn({}, {
      ...directCtx, getContextUsage: () => ({ tokens: 80_000, contextWindow: 1_000_000, percent: 8 }),
    });
    expect(low.message.content).not.toContain("/compact");
    expect(h.notices).toHaveLength(noticeCount);

    const highContext = {
      ...directCtx, getContextUsage: () => ({ tokens: 680_000, contextWindow: 1_000_000, percent: 68 }),
    };
    const high = await beforeTurn({}, highContext);
    expect(high.systemPrompt).toBe(low.systemPrompt);
    expect(high.message).toBeUndefined();
    expect(h.notices.at(-1)).toContain("68% (~680K / 1M). Run /compact");
    await beforeTurn({}, highContext);
    expect(h.notices).toHaveLength(noticeCount + 1);
  });

  it("preserves distinct taste promotions and makes concurrent repeats idempotent", async () => {
    const repo = await makeTempRepo();
    await saveShadowRubric(repo, [
      { id: "no-em-dashes", title: "No em dashes", rule: "Use commas or periods." },
      { id: "hold-altitude-defer-mechanics", title: "Hold altitude", rule: "Defer mechanics until needed." },
    ].map((rule) => ({
      ...rule, status: "active", source: "chat_critique", evidenceCount: 2,
      confidence: 0.9, updatedAt: "2026-12-13T00:00:00.000Z",
    })));
    const h = createHarness();
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo, llmOverride: {
      async complete() {
        return { text: "", stopReason: "stop", toolCalls: [] };
      },
    } });
    const ctx = h.makeCtx(repo);
    const manageTaste = h.tools.get("manage_taste");
    const promote = (id: string) =>
      manageTaste.execute(id, { action: "promote", id }, undefined, undefined, ctx);
    const results = await Promise.all([
      promote("no-em-dashes"), promote("hold-altitude-defer-mechanics"), promote("no-em-dashes"),
    ]);
    expect(results.map((result) => result.details.status).sort())
      .toEqual(["already_promoted", "promoted", "promoted"]);
    const taste = await readFile(path.join(repo, ".proser", "TASTE.md"), "utf8");
    expect(taste.match(/\*\*No em dashes:\*\*/g)).toHaveLength(1);
    expect(taste.match(/\*\*Hold altitude:\*\*/g)).toHaveLength(1);
    expect((await loadShadowRubric(repo)).map((entry) => entry.status)).toEqual(["promoted", "promoted"]);
  });

  it.each(["woven", "stub", "headed stub", "shortened", "unrelated"] as const)("handles the %s response to orientation promotion", async (response) => {
    const repo = await makeTempRepo();
    const guidePath = path.join(repo, ".proser/TASTE.md");
    const existing = "# Taste\n\nWrite as an engineer sharing what worked. Readers know their own stack and need enough context to see where a new tool fits before they decide whether to try it.\n";
    const rule = "Give readers a runnable example when they need proof.";
    const woven = `${existing.trimEnd()} ${rule}\n`;
    const replies = {
      woven,
      stub: "Here is the revised guide.",
      "headed stub": "# Taste\n\nSure, here is the updated guide.",
      shortened: "# Taste\n\nWrite as an engineer sharing what worked.",
      unrelated: "# Taste\n\nDeployments start with authentication credentials, network settings, database connections, container health checks, persistent volumes, namespace quotas, load balancer annotations, rollback procedures, release gates, monitoring alerts, and availability checks.",
    };
    await writeFile(guidePath, existing);
    await saveShadowRubric(repo, [{
      id: "proof", title: "Runnable proof", rule: "Give readers a runnable example when they need proof.",
      status: "active", source: "chat_critique", evidenceCount: 2, confidence: 0.9, updatedAt: "2026-12-13T00:00:00.000Z",
    }]);
    const h = createHarness();
    const requests: LlmRequest[] = [];
    let lockHeld = false;
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo, llmOverride: {
      async complete(request) {
        requests.push(request);
        const locks = await readdir(path.join(repo, ".proser/state/locks")).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
        lockHeld = locks.includes("shadow-rubric.json.lock");
        return { text: replies[response], stopReason: "stop", toolCalls: [] };
      },
    } });
    const result = await h.tools.get("manage_taste").execute("proof", { action: "promote", id: "proof" }, undefined, undefined, h.makeCtx(repo));
    expect(result.details.status).toBe("promoted");
    const expected = response === "woven" ? woven : `${existing}- **Runnable proof:** ${rule}\n`;
    expect(await readFile(guidePath, "utf8")).toBe(expected);
    expect(requests.map((request) => request.role)).toEqual(["tasteObserver"]);
    expect(lockHeld).toBe(false);
    expect(requests[0].messages[0].content).toContain(existing.trim());
  });

  it("supports /proser-taste list, promote (TASTE.md and exemplars with hygiene guard), and dismiss", async () => {
    const repo = await makeTempRepo();
    await saveConfig(repo, { ...await loadConfig(repo), lint: { forbidEmDash: true } });
    await saveShadowRubric(repo, [
      {
        id: "opening-register",
        title: "Opening register",
        status: "active",
        rule: "Open directly on the reader's concrete job in connected prose.",
        source: "chat_critique",
        evidenceCount: 3,
        confidence: 0.75,
        surfaces: ["readme"],
        updatedAt: "2026-12-13T00:02:00.000Z",
      },
      {
        id: "caveat-restraint",
        title: "Caveat restraint",
        status: "active",
        rule: "Keep quickstarts focused on the happy path and link out to hardening guides.",
        source: "manual_ide_diff",
        evidenceCount: 2,
        confidence: 2 / 3,
        surfaces: ["quickstart"],
        updatedAt: "2026-12-13T00:01:00.000Z",
      },
      {
        id: "em-dash-unsafe",
        title: "Cadence",
        status: "active",
        rule: "Use short clauses \u2014 when helpful.",
        source: "chat_critique",
        evidenceCount: 2,
        confidence: 2 / 3,
        updatedAt: "2026-12-13T00:00:30.000Z",
      },
      {
        id: "single-sample",
        title: "Verbosity",
        status: "hypothesis",
        rule: "Trim filler words.",
        source: "chat_critique",
        evidenceCount: 1,
        confidence: 0.5,
        updatedAt: "2026-12-13T00:00:00.000Z",
      },
    ]);

    const h = createHarness();
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo, defaultDoc: "README.md", llmOverride: {
      async complete() {
        return { text: "", stopReason: "stop", toolCalls: [] };
      },
    } });
    const ctx = h.makeCtx(repo);
    const tasteCmd = h.commands.get("proser-taste");
    expect(tasteCmd).toBeDefined();

    // list ranks by evidenceCount and flags evidenceCount >= 2 as ready to promote
    await tasteCmd.handler("list", ctx);
    const listNotice = h.notices.at(-1) ?? "";
    expect(listNotice).toContain("opening-register");
    expect(listNotice).toContain("[ready to promote]");
    expect(listNotice.indexOf("opening-register")).toBeLessThan(listNotice.indexOf("single-sample"));
    expect(listNotice).not.toContain("single-sample (hypothesis, evidence=1, conf=50%) [ready to promote]");

    // promote blocks single-sample hypothesis without --force
    await tasteCmd.handler("promote single-sample", ctx);
    expect(h.notices.at(-1)).toContain("needs >= 2");

    // promote blocks em-dash violation via guide hygiene guard without marking promoted
    await tasteCmd.handler("promote em-dash-unsafe", ctx);
    expect(h.notices.at(-1)).toContain("hygiene guard");
    expect((await loadShadowRubric(repo)).find((e) => e.id === "em-dash-unsafe")?.status).toBe("active");

    // promote into TASTE.md
    await tasteCmd.handler("promote opening-register", ctx);
    expect(h.notices.at(-1)).toContain("TASTE.md");
    const tasteFile = await readFile(path.join(repo, ".proser", "TASTE.md"), "utf8");
    expect(tasteFile).toContain("**Opening register:** Open directly on the reader's concrete job in connected prose.");
    expect(tasteFile).not.toContain("Clipped staccato");
    expect((await loadShadowRubric(repo)).find((e) => e.id === "opening-register")?.status).toBe("promoted");

    // promote into exemplars/<surface>.md
    await tasteCmd.handler("promote caveat-restraint exemplar", ctx);
    expect(h.notices.at(-1)).toContain(path.join(".proser", "exemplars", "quickstart.md"));
    const exemplarFile = await readFile(path.join(repo, ".proser", "exemplars", "quickstart.md"), "utf8");
    expect(exemplarFile).toContain("## Caveat restraint");
    expect(exemplarFile).toContain("Keep quickstarts focused on the happy path");
    expect((await loadShadowRubric(repo)).find((e) => e.id === "caveat-restraint")?.status).toBe("promoted");

    // dismiss removes false-positive entry
    await tasteCmd.handler("dismiss single-sample", ctx);
    expect(h.notices.at(-1)).toContain('Dismissed preference "single-sample"');
    const finalEntries = await loadShadowRubric(repo);
    expect(finalEntries.find((e) => e.id === "single-sample")).toBeUndefined();
  });

  it("attaches whispered alignment notes on before_agent_start, respects /proser-coach toggle, and feeds filtered preferences to critique_doc", async () => {
    const repo = await makeTempRepo();
    const llmRequests: LlmRequest[] = [];

    const fakeLlm: LlmClient = {
      async complete(req): Promise<LlmResponse> {
        llmRequests.push(req);
        if (req.role === "tasteObserver") {
          return {
            text: "",
            toolCalls: [{
              id: "align-1",
              name: "submit_alignment",
              arguments: {
                whisper: "Lead with what the tool does directly; do not swing into choppy fragments.",
                mutations: [
                  {
                    kind: "add",
                    entry: {
                      id: "direct-opening",
                      title: "Direct opening",
                      rule: "Lead with the concrete job immediately in connected prose.",
                    },
                  },
                ],
              },
            }],
            stopReason: "toolUse",
          };
        }
        return {
          text: JSON.stringify({
            status: "pass",
            pillars: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
            summary: "Looks sharp.",
            findings: [],
          }),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const h = createHarness();
    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      defaultDoc: "README.md",
      llmOverride: fakeLlm,
    });
    const ctx = h.makeCtx(repo);

    const beforeOut = await h.handlers.get("before_agent_start")![0](
      { prompt: "This opening is way too essayistic and full of throat-clearing." },
      ctx,
    );
    expect(beforeOut.systemPrompt).toContain("editorial agent");
    expect(beforeOut.message).toMatchObject({
      customType: "editorial_alignment",
      display: true,
    });
    expect(beforeOut.message.content).toContain("Lead with what the tool does directly");

    const observed = await loadShadowRubric(repo);
    expect(observed.find((e) => e.id === "direct-opening")).toMatchObject({
      title: "Direct opening",
      status: "hypothesis",
      evidenceCount: 1,
    });

    // Disabling via /proser-coach off skips the Alignment Co-Agent completely
    await h.commands.get("proser-coach").handler("off", ctx);
    const beforeOff = await h.handlers.get("before_agent_start")![0](
      { prompt: "This opening is still way too essayistic." },
      ctx,
    );
    expect(beforeOff.message).toBeUndefined();
    expect(llmRequests.filter((r) => r.role === "tasteObserver")).toHaveLength(1);

    // Re-enable with hidden whispers
    await h.commands.get("proser-coach").handler("on", ctx);
    await h.commands.get("proser-coach").handler("hide", ctx);
    const beforeHidden = await h.handlers.get("before_agent_start")![0](
      { prompt: "Still too essayistic." },
      ctx,
    );
    expect(beforeHidden.message?.display).toBe(false);

    // Seed 10 active entries and confirm critique_doc caps preferences to 8 entries
    await saveShadowRubric(
      repo,
      Array.from({ length: 10 }, (_, idx) => ({
        id: `active-${idx}`,
        title: `Active Check ${idx}`,
        rule: `Good target ${idx}`,
        status: "active" as const,
        source: "chat_critique" as const,
        evidenceCount: idx + 2,
        confidence: (idx + 2) / (idx + 3),
        updatedAt: `2026-12-13T00:${String(idx).padStart(2, "0")}:00.000Z`,
      })),
    );

    await h.tools.get("critique_doc").execute("tc-crit", { doc: "README.md" }, undefined, undefined, ctx);
    const criticReq = llmRequests.find((r) => r.role === "critic");
    expect(criticReq?.systemPrompt).toContain("## Author preferences");
    expect(criticReq?.systemPrompt).not.toContain("SHADOW RUBRIC");
    expect(criticReq?.systemPrompt.match(/^- \[[^\]]+\] \*\*Active Check /gm)).toHaveLength(8);
  });

  it("keeps Fork Drafting active after custom alignment whispers and persists run artifacts and coach logs", async () => {
    const repo = await makeTempRepo();
    const h = createHarness();
    const forkCalls: Context[] = [];
    const model = { id: "editorial", provider: "openai-codex", api: "openai-responses" as const };
    const ctx = {
      ...h.makeCtx(repo),
      model,
      getSystemPrompt: () => "Exact Editorial prompt",
      modelRegistry: {
        find: () => undefined,
        streamSimple(_model: unknown, context: Context) {
          forkCalls.push(context);
          return {
            result: async () => ({
              stopReason: "stop",
              content: [{ type: "text", text: "# Demo\n\nForked draft grounded in real CLI tasks." }],
            }),
          };
        },
      },
    };

    const fakeLlm: LlmClient = {
      async complete(req): Promise<LlmResponse> {
        if (req.role === "tasteObserver") {
          return {
            text: "",
            toolCalls: [{
              id: "align-1",
              name: "submit_alignment",
              arguments: {
                whisper: "Lead with concrete user tasks, not internal plumbing.",
                mutations: [{
                  kind: "add",
                  entry: {
                    id: "task-first-lead",
                    title: "Task-first lead",
                    rule: "Open with what the user does with the tool rather than internal mechanics.",
                  },
                }],
              },
            }],
            stopReason: "toolUse",
          };
        }
        if (req.role === "critic") {
          const promptText = req.messages
            .map((m) => (typeof m.content === "string" ? m.content : ""))
            .join("\n");
          const aIsFork = promptText.indexOf("Forked draft") < promptText.indexOf("Fresh draft");
          const strongScores = { altitude: 5, voice_anti_slop: 4, grounding: 5, concision: 4 };
          const weakerScores = { altitude: 3, voice_anti_slop: 4, grounding: 3, concision: 4 };
          return {
            text: "",
            toolCalls: [{
              id: "pair-1",
              name: "submit_pairwise_review",
              arguments: {
                winner: aIsFork ? "A" : "B",
                scoresA: aIsFork ? strongScores : weakerScores,
                scoresB: aIsFork ? weakerScores : strongScores,
                rationale: "Selected draft stays grounded in real CLI workflows.",
                remainingDefects: [],
              },
            }],
            stopReason: "toolUse",
          };
        }
        return {
          text: "# Demo\n\nFresh draft explaining architecture overview.",
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      defaultDoc: "README.md",
      llmOverride: fakeLlm,
    });

    const beforeOut = await h.handlers.get("before_agent_start")![0](
      { prompt: "Too much internal plumbing in the opening, lead with what users actually do." },
      ctx,
    );
    expect(beforeOut.message?.customType).toBe("editorial_alignment");

    const coachLog = (await readFile(path.join(repo, ".proser", "state", "coach-log.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(coachLog).toHaveLength(1);
    expect(coachLog[0]).toMatchObject({
      trigger: "user_critique",
      skipped: false,
      whisper: "Lead with concrete user tasks, not internal plumbing.",
    });

    // Simulate Pi's context_with_system carrying the custom alignment message before convertToLlm
    await h.handlers.get("context_with_system")![0](
      {
        messages: [
          { role: "system", content: "Pi scaffold", timestamp: 1 },
          { role: "user", content: [{ type: "text", text: "Approved direction." }], timestamp: 2 },
          {
            role: "custom",
            customType: "editorial_alignment",
            content: beforeOut.message.content,
            display: true,
            timestamp: 3,
          },
        ],
      },
      ctx,
    );

    const writeRes = await h.tools.get("draft_doc").execute(
      "tc-fork-fresh",
      { doc: "README.md", lifecycle: "fresh_doc", steer_prompt: "Rewrite the opening." },
      undefined,
      undefined,
      ctx,
    );

    expect(forkCalls).toHaveLength(1);
    const forkMessages = forkCalls[0].messages;
    expect(forkMessages.some((m) => (m as { role: string }).role === "custom")).toBe(false);
    expect(
      forkMessages.some(
        (m) => m.role === "user" && typeof m.content === "string" && m.content.includes("Lead with concrete user tasks"),
      ),
    ).toBe(true);

    // Editorial agent sees blind 1-5 ranked scorecard + inline previews without generator provenance ("fork"/"fresh")
    const editorialReply = writeRes.content[0].text;
    expect(editorialReply).toContain("Candidate 1 (4.5/5) vs Candidate 2 (3.5/5)");
    expect(editorialReply).toContain("altitude 5 | voice 4 | grounding 5 | concision 4");
    expect(editorialReply).toContain("Selected draft stays grounded in real CLI workflows.");
    expect(editorialReply).toContain("candidate-1.md");
    expect(editorialReply).toContain("candidate-2.md");
    expect(editorialReply).not.toMatch(/\bhistory_iterative\b|\bcold_blind\b/i);
    expect(writeRes.details.candidates).toHaveLength(2);
    expect(writeRes.details.candidates[0]).toMatchObject({ rank: 1, applied: true, average: 4.5 });
    expect(writeRes.details.candidates[1]).toMatchObject({ rank: 2, applied: false, average: 3.5 });

    expect(writeRes.details.runDir).toMatch(/^\.proser\/state\/runs\/readme\//);
    const runAbs = path.join(repo, writeRes.details.runDir);
    expect(await readFile(path.join(runAbs, "candidate-1.md"), "utf8")).toContain("Forked draft");
    expect(await readFile(path.join(runAbs, "candidate-2.md"), "utf8")).toContain("Fresh draft");
    const reviewRecord = JSON.parse(await readFile(path.join(runAbs, "review.json"), "utf8"));
    expect(reviewRecord).toMatchObject({
      target: "README.md",
      ranked: [
        { rank: 1, applied: true, source: "history_iterative", average: 4.5 },
        { rank: 2, applied: false, source: "adversarial_challenger", average: 3.5 },
      ],
      pairwise: {
        winner: "A",
        selectedAverage: 4.5,
        runnerUpAverage: 3.5,
        rationale: "Selected draft stays grounded in real CLI workflows.",
      },
    });
  });

  it("keeps before_agent_start systemPrompt stable across focus and explicit taste promotions", async () => {
    const repo = await makeTempRepo();
    await writeFile(path.join(repo, "guide.md"), "# Guide\n");
    const fakeLlm: LlmClient = {
      async complete(req): Promise<LlmResponse> {
        if (req.role === "tasteObserver") {
          return {
            text: JSON.stringify({ mutations: [{
              kind: "add", explicit: true,
              entry: { id: "dash-style", title: "Dash style", rule: "Use periods instead of em dashes." },
            }] }),
            toolCalls: [], stopReason: "stop",
          };
        }
        if (req.role === "critic") {
          return { text: '{"status":"pass"}', toolCalls: [], stopReason: "stop" };
        }
        return { text: "# Demo\n\nUpdated body.\n", toolCalls: [], stopReason: "stop" };
      },
    };
    const h = createHarness();
    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      defaultDoc: "README.md",
      llmOverride: fakeLlm,
    });
    const ctx = h.makeCtx(repo);

    const beforeFirst = await h.handlers.get("before_agent_start")![0]({}, ctx);
    await h.tools.get("write_plan").execute(
      "tc-plan",
      { doc: "README.md", content: "Audience: developers.\nGoal: explain usage." },
      undefined,
      undefined,
      ctx,
    );
    await h.tools.get("draft_doc").execute(
      "tc-draft",
      { doc: "README.md", lifecycle: "fresh_doc", steer_prompt: "Rewrite concisely." },
      undefined,
      undefined,
      ctx,
    );
    const beforeAfterDraft = await h.handlers.get("before_agent_start")![0]({}, ctx);
    expect(beforeAfterDraft.systemPrompt).toBe(beforeFirst.systemPrompt);
    expect(beforeFirst.message?.content).toContain("## Workspace & focus context");
    expect(beforeAfterDraft.message).toBeUndefined();

    await h.commands.get("proser-doc").handler("guide.md", ctx);
    const highContext = { ...ctx, getContextUsage: () => ({ tokens: 85_000 }) };
    const changed = await h.handlers.get("before_agent_start")![0]({ prompt: "Never use em dashes." }, highContext);
    expect(changed.systemPrompt).toBe(beforeFirst.systemPrompt);
    expect(changed.message?.content).toContain("focusedDoc: guide.md");
    expect(changed.message?.content).toContain("Use periods instead of em dashes.");
    expect(changed.message?.content).not.toContain("workspaceDocs");
    expect((await h.handlers.get("before_agent_start")![0]({}, highContext)).message).toBeUndefined();

    await h.handlers.get("session_tree")![0]({}, highContext);
    const rewound = await h.handlers.get("before_agent_start")![0]({}, highContext);
    expect(rewound.systemPrompt).toContain("Use periods instead of em dashes.");
    expect(rewound.message?.content).toContain("## Workspace & focus context");

    const updated = await h.tools.get("update_guide").execute(
      "editorial-guide", { file: "EDITORIAL.md", content: "Lead with a result." }, undefined, undefined, highContext,
    );
    expect(updated.details.ok).toBe(true);
    const afterGuide = await h.handlers.get("before_agent_start")![0]({}, highContext);
    expect(afterGuide.systemPrompt).toBe(rewound.systemPrompt);
    expect(afterGuide.message?.content).toContain("Editorial guide changed: EDITORIAL.md");

    await h.handlers.get("session_compact")![0]({}, highContext);
    const compacted = await h.handlers.get("before_agent_start")![0]({}, highContext);
    expect(compacted.systemPrompt).toContain("Lead with a result.");
    expect(compacted.message?.content).toContain("## Workspace & focus context");
  });

  it("defaults writer and critic to the active session model, omits strategy param, races Fork + Fresh on continue, and surfaces combined failure diagnostics", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "proser-pi-ext-"));
    tempDirs.push(repo);
    await writeFile(path.join(repo, "README.md"), "# Demo\n\nInitial text.\n", "utf8");

    const requests: LlmRequest[] = [];
    const forkCalls: Context[] = [];
    const activeModel = { id: "gemini-4-neon", provider: "google-ai-ultra", api: "google-generative-ai" as const };
    const disabledFirstModel = { id: "claude-fable-5", provider: "opencode", api: "anthropic-messages" as const };

    const h = createHarness();
    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      defaultDoc: "README.md",
      llmOverride: {
        async complete(req): Promise<LlmResponse> {
          requests.push(req);
          if (req.role === "critic") {
            return {
              text: "",
              toolCalls: [{
                id: "pw",
                name: "submit_pairwise_review",
                arguments: {
                  winner: "B",
                  scoresA: { altitude: 3, voice_anti_slop: 3, grounding: 3, concision: 3 },
                  scoresB: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                  rationale: "Candidate B is tighter.",
                  remainingDefects: [],
                },
              }],
              stopReason: "toolUse",
            };
          }
          return { text: "# Demo\n\nFresh draft on session model.\n", toolCalls: [], stopReason: "stop" };
        },
      },
    });

    // draft_doc should not expose a manual strategy selector
    expect(h.tools.get("draft_doc").parameters.properties.strategy).toBeUndefined();

    const ctx = {
      ...h.makeCtx(repo),
      model: activeModel,
      getSystemPrompt: () => "Editorial prompt",
      modelRegistry: {
        find: () => undefined,
        getAvailable: () => [disabledFirstModel, activeModel],
        streamSimple: (_m: unknown, context: Context) => {
          forkCalls.push(context);
          return {
            result: async () => ({
              stopReason: "stop" as const,
              content: [{ type: "text" as const, text: "# Demo\n\nFork draft on session model." }],
            }),
          };
        },
      },
    };

    await h.handlers.get("context_with_system")![0](
      {
        messages: [
          { role: "system", content: "Editorial prompt", timestamp: 1 },
          { role: "user", content: [{ type: "text", text: "Tighten the opening." }], timestamp: 2 },
        ],
      },
      ctx,
    );

    const res = await h.tools.get("draft_doc").execute(
      "tc-continue-race",
      { doc: "README.md", lifecycle: "continue", steer_prompt: "Tighten the opening." },
      undefined,
      undefined,
      ctx,
    );
    expect(res.details.candidates).toHaveLength(2);
    expect(forkCalls).toHaveLength(1);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    for (const req of requests) {
      expect(req.provider).toBe("google-ai-ultra");
      expect(req.model).toBe("gemini-4-neon");
    }

    // When both Fork and Fresh fail, surface both failure reasons cleanly
    const failingH = createHarness();
    registerProserPiExtension(failingH.fakePi, {
      defaultRepoRoot: repo,
      defaultDoc: "README.md",
      llmOverride: {
        async complete(): Promise<LlmResponse> {
          throw new Error("fresh 403 error");
        },
      },
    });
    const failingCtx = {
      ...failingH.makeCtx(repo),
      model: activeModel,
      getSystemPrompt: () => "Editorial prompt",
      modelRegistry: {
        find: () => undefined,
        getAvailable: () => [activeModel],
        streamSimple: () => ({
          result: async () => ({
            stopReason: "toolUse" as const,
            content: [{ type: "toolCall" as const, id: "t1", name: "draft_doc", arguments: {} }],
          }),
        }),
      },
    };
    await failingH.handlers.get("context_with_system")![0](
      {
        messages: [
          { role: "system", content: "Editorial prompt", timestamp: 1 },
          { role: "user", content: [{ type: "text", text: "Draft." }], timestamp: 2 },
        ],
      },
      failingCtx,
    );
    await expect(
      failingH.tools.get("draft_doc").execute(
        "tc-both-fail",
        { doc: "README.md", lifecycle: "fresh_doc", steer_prompt: "Draft." },
        undefined,
        undefined,
        failingCtx,
      ),
    ).rejects.toThrow(/draft_doc.*fresh 403 error/);
  });

  it("closes the taste loop: records preferenceAttribution in review.json, feeds it to Coach on next turn, and commits/dismisses via manage_taste", async () => {
    const repo = await makeTempRepo();
    await saveShadowRubric(repo, [
      {
        id: "grounded-headings",
        title: "Grounded headings",
        rule: "Use plain engineering headings instead of snappy slogans.",
        status: "active",
        source: "chat_critique",
        evidenceCount: 2,
        confidence: 0.75,
        updatedAt: "2026-12-13T00:00:00.000Z",
      },
      {
        id: "drop-me",
        title: "Temporary test rule",
        rule: "Avoid tables entirely.",
        status: "hypothesis",
        source: "chat_critique",
        evidenceCount: 1,
        confidence: 0.5,
        updatedAt: "2026-12-13T00:01:00.000Z",
      },
    ]);

    const coachPrompts: string[] = [];
    const model = { id: "editorial", provider: "openai-codex", api: "openai-responses" as const };
    const h = createHarness();
    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      defaultDoc: "README.md",
      llmOverride: {
        async complete(req): Promise<LlmResponse> {
          if (req.role === "critic") {
            const prompt = req.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
            const aIsPlain = prompt.indexOf("Plain technical headings") < prompt.indexOf("Cold candidate");
            const winnerSlot = aIsPlain ? "A" : "B";
            return {
              text: "",
              toolCalls: [{
                id: "pw-attr",
                name: "submit_pairwise_review",
                arguments: {
                  winner: winnerSlot,
                  scoresA: aIsPlain
                    ? { altitude: 4, voice_anti_slop: 5, grounding: 4, concision: 4 }
                    : { altitude: 3, voice_anti_slop: 3, grounding: 4, concision: 4 },
                  scoresB: aIsPlain
                    ? { altitude: 3, voice_anti_slop: 3, grounding: 4, concision: 4 }
                    : { altitude: 4, voice_anti_slop: 5, grounding: 4, concision: 4 },
                  rationale: "Selected draft uses plain technical headings.",
                  remainingDefects: [],
                  preferenceAttribution: [
                    { id: "grounded-headings", favored: winnerSlot, note: "Plain headings beat slogans" },
                  ],
                },
              }],
              stopReason: "toolUse",
            };
          }
          if (req.role === "tasteObserver") {
            coachPrompts.push(req.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n"));
            return {
              text: "",
              toolCalls: [{
                id: "coach-1",
                name: "submit_alignment",
                arguments: {
                  whisper: "The author confirmed plain headings work well; consider proposing grounded-headings for TASTE.md via manage_taste.",
                  mutations: [{ kind: "reinforce", id: "grounded-headings" }],
                },
              }],
              stopReason: "toolUse",
            };
          }
          return { text: "# Demo\n\nCold candidate draft.\n", toolCalls: [], stopReason: "stop" };
        },
      },
    });

    const ctx = {
      ...h.makeCtx(repo),
      model,
      getSystemPrompt: () => "Editorial agent",
      modelRegistry: {
        find: () => undefined,
        streamSimple: () => ({
          result: async () => ({
            stopReason: "stop" as const,
            content: [{ type: "text" as const, text: "# Demo\n\nPlain technical headings draft." }],
          }),
        }),
      },
    };
    await h.handlers.get("context_with_system")![0](
      {
        messages: [
          { role: "system", content: "Editorial agent", timestamp: 1 },
          { role: "user", content: [{ type: "text", text: "Draft README." }], timestamp: 2 },
        ],
      },
      ctx,
    );

    const draftRes = await h.tools.get("draft_doc").execute(
      "tc-attr",
      { doc: "README.md", direction: "Write README with clear headings." },
      undefined,
      undefined,
      ctx,
    );
    const reviewJson = JSON.parse(await readFile(path.join(repo, draftRes.details.runDir, "review.json"), "utf8"));
    expect(reviewJson.pairwise.preferenceAttribution).toEqual([
      { id: "grounded-headings", favored: "Candidate 1", note: "Plain headings beat slogans" },
    ]);

    await h.handlers.get("session_tree")![0]({}, ctx);
    await h.handlers.get("before_agent_start")![0](
      { prompt: "Those headings feel grounded." }, ctx,
    );
    expect(coachPrompts.at(-1)).not.toContain("[grounded-headings] favored Candidate 1");
    coachPrompts.length = 0;
    h.entries.push({ type: "message", message: { role: "toolResult", toolName: "draft_doc", details: draftRes.details } });
    await h.handlers.get("session_tree")![0]({}, ctx);

    // Next user turn feeds latestRunContext (including preferenceAttribution) to Coach
    const beforeOut = await h.handlers.get("before_agent_start")![0](
      { prompt: "Yes, those plain headings feel much more grounded and calm." },
      ctx,
    );
    expect(coachPrompts).toHaveLength(1);
    expect(coachPrompts[0]).toContain("[grounded-headings] favored Candidate 1");
    expect(beforeOut.message?.content).toContain("grounded-headings");

    // manage_taste lists, previews generalized wording, promotes grounded-headings into .proser/TASTE.md, and dismisses drop-me
    const listed = await h.tools.get("manage_taste").execute("mt-1", { action: "list" }, undefined, undefined, ctx);
    expect(listed.content[0].text).toContain("grounded-headings");
    expect(listed.content[0].text).toContain("[ready to propose]");

    const previewed = await h.tools.get("manage_taste").execute(
      "mt-preview",
      { action: "preview_promote", id: "grounded-headings" },
      undefined,
      undefined,
      ctx,
    );
    expect(previewed.details.status).toBe("preview");

    const promoted = await h.tools.get("manage_taste").execute(
      "mt-2",
      {
        action: "promote",
        id: "grounded-headings",
        override_rule: "Use plain engineering headings instead of snappy slogans.",
      },
      undefined,
      undefined,
      ctx,
    );
    expect(promoted.details.status).toBe("promoted");
    const tasteMd = await readFile(path.join(repo, ".proser", "TASTE.md"), "utf8");
    expect(tasteMd).toContain("**Grounded headings:** Use plain engineering headings instead of snappy slogans.");

    const dismissed = await h.tools.get("manage_taste").execute(
      "mt-3",
      { action: "dismiss", id: "drop-me" },
      undefined,
      undefined,
      ctx,
    );
    expect(dismissed.details.status).toBe("dismissed");
    expect((await loadShadowRubric(repo)).some((e) => e.id === "drop-me")).toBe(false);
  });

  it("applies direct-driven wording faithfully while blindly scoring independent challengers and surfacing higher-scoring options", async () => {
    const repo = await makeTempRepo();
    await writeFile(path.join(repo, "README.md"), "# Verdict\n\nOld intro.\n", "utf8");
    const forkPrompts: string[] = [];
    const coldPrompts: string[] = [];
    const criticPrompts: string[] = [];

    const h = createHarness();
    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      defaultDoc: "README.md",
      llmOverride: {
        async complete(req) {
          if (req.role === "writer") {
            const promptText = `${req.systemPrompt}\n${req.messages.map((m) => m.content).join("\n")}`;
            coldPrompts.push(promptText);
            return {
              text: "",
              toolCalls: [
                {
                  id: "multi-challenger",
                  name: "submit_draft_options",
                  arguments: {
                    options: [
                      {
                        angle: "Direct house-voice opening",
                        markdown: "# Verdict\n\nVerdict compiles authorization policies into parameterized SQL queries.",
                      },
                      {
                        angle: "Compact capability summary",
                        markdown: "# Verdict\n\nDefine access rules once and run them directly inside PostgreSQL.",
                      },
                    ],
                  },
                },
              ],
              stopReason: "toolUse",
            };
          }
          if (req.role === "critic") {
            const prompt = req.messages.map((m) => m.content).join("\n");
            criticPrompts.push(prompt);
            if (req.tools?.some((t) => t.name === "submit_pairwise_review")) {
              const aIsChallenger = prompt.split("DRAFT B:")[0]?.includes("compiles authorization policies");
              return {
                text: "",
                toolCalls: [
                  {
                    id: "pw-dd",
                    name: "submit_pairwise_review",
                    arguments: {
                      winner: aIsChallenger ? "A" : "B",
                      scoresA: aIsChallenger
                        ? { altitude: 5, voice_anti_slop: 5, grounding: 4, concision: 5 }
                        : { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                      scoresB: aIsChallenger
                        ? { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 }
                        : { altitude: 5, voice_anti_slop: 5, grounding: 4, concision: 5 },
                      rationale: "The direct house-voice opening avoids essayistic buildup.",
                      remainingDefects: [],
                    },
                  },
                ],
                stopReason: "toolUse",
              };
            }
            const isFaithful = prompt.includes("Modern software teams have long struggled");
            const isStrong = prompt.includes("compiles authorization policies");
            return {
              text: "",
              toolCalls: [
                {
                  id: "rev-dd",
                  name: "submit_review",
                  arguments: {
                    status: isFaithful ? "critique" : "pass",
                    pillars: isFaithful
                      ? { altitude: 2, voice_anti_slop: 2, grounding: 3, concision: 3 }
                      : isStrong
                        ? { altitude: 5, voice_anti_slop: 5, grounding: 4, concision: 5 }
                        : { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                    summary: isFaithful ? "Opens with essayistic throat-clearing." : "Direct and grounded.",
                    findings: isFaithful
                      ? [{ quote: "Modern software teams have long struggled", detail: "Essayistic cold open", suggestion: "Lead with what Verdict does." }]
                      : [],
                  },
                },
              ],
              stopReason: "toolUse",
            };
          }
          return { text: "{}", toolCalls: [], stopReason: "stop" };
        },
      },
    });

    const ctx = {
      cwd: repo,
      hasUI: false,
      getSystemPrompt: () => "Editorial agent",
      model: { provider: "openai", id: "gpt-5.4", api: "openai-responses" as const },
      modelRegistry: {
        find: () => undefined,
        getAvailable: () => [],
        findOfType: (_type: "classifier", provider: string, id: string) =>
          provider === "opencode" && id === "jev-1.14"
            ? { type: "classifier" as const, provider, id, api: "typesafe-system-one" }
            : undefined,
        getAvailableOfType: async () => [
          { type: "classifier" as const, provider: "opencode", id: "jev-1.14", api: "typesafe-system-one" },
        ],
        classify: async (_model: any, context: any) => {
          const qKey = Object.keys(context.questions)[0];
          if (qKey === "verbatim_ghostwriting") {
            return {
              stopReason: "stop" as const,
              answers: {
                verbatim_ghostwriting: {
                  type: "bool" as const,
                  probability: 0.92,
                },
              },
            };
          }
          return {
            stopReason: "stop" as const,
            answers: {
              [qKey]: { type: "bool" as const, probability: 0.9 },
            },
          };
        },
        streamSimple: (_model: any, context: any) => {
          const lastUser = context.messages[context.messages.length - 1];
          const text = typeof lastUser?.content === "string" ? lastUser.content : "";
          forkPrompts.push(text);
          const isFaithfulCall = text.toLowerCase().includes("faithfully");
          return {
            result: async () => ({
              role: "assistant",
              stopReason: "stop",
              content: [
                {
                  type: "text",
                  text: isFaithfulCall
                    ? "# Verdict\n\nModern software teams have long struggled with authorization sprawl."
                    : "# Verdict\n\nVerdict embeds Datalog policy evaluation directly into your database queries.",
                },
              ],
            }),
          };
        },
      },
    };

    await h.handlers.get("context_with_system")![0](
      {
        messages: [
          { role: "system", content: "Editorial agent", timestamp: 1 },
          { role: "user", content: [{ type: "text", text: "Let's refine the intro wording." }], timestamp: 2 },
        ],
      },
      ctx,
    );

    const draftRes = await h.tools.get("draft_doc").execute(
      "tc-dd",
      {
        doc: "README.md",
        direction: "Use this opening wording: 'Modern software teams have long struggled with authorization sprawl.'",
      },
      undefined,
      undefined,
      ctx,
    );

    // Faithful proposed wording is applied to disk by default (not overwritten by higher-scoring challenger or repair pass),
    // and is NOT eliminated even though it scored 2.5/5 (< 3.0).
    const onDisk = await readFile(path.join(repo, "README.md"), "utf8");
    expect(onDisk).toContain("Modern software teams have long struggled with authorization sprawl.");
    expect(draftRes.details.directDriven).toBe(true);
    expect(draftRes.details.appliedCandidate).toBeGreaterThan(1);

    // Fork ran both a faithful pass and a baseline-to-beat challenger pass, and Cold Multi-Draft was told to write independently.
    expect(forkPrompts.some((p) => p.toLowerCase().includes("faithfully"))).toBe(true);
    expect(forkPrompts).toHaveLength(1);
    expect(coldPrompts.some((p) => p.includes("Incumbent framing to pressure-test"))).toBe(true);
    expect(criticPrompts.length).toBeGreaterThan(0);
    for (const prompt of criticPrompts) {
      expect(prompt).not.toContain("## Editorial direction for this pass");
      expect(prompt).not.toContain("Use this opening wording:");
    }

    // Tool output clearly flags that Candidate 1 scored higher than the applied wording, and select_draft switches cleanly to Candidate 1.
    const outText = draftRes.content[0].text;
    expect(outText).toContain("[applied]");
    expect(outText).toContain("[requested wording]");
    expect(outText).toContain("scored higher");

    const switched = await h.tools.get("select_draft").execute(
      "sd-dd",
      { doc: "README.md", run_dir: draftRes.details.runDir, candidate: 1, reason: "Adopt stronger non-essayistic opening" },
      undefined,
      undefined,
      ctx,
    );
    expect(switched.details.status).toBe("ok");
    const afterSwitch = await readFile(path.join(repo, "README.md"), "utf8");
    expect(afterSwitch).toContain("Verdict compiles authorization policies into parameterized SQL queries.");
  });

  it("surfaces unresolved remainingDefects in draft_doc output and details", async () => {
    const repo = await makeTempRepo();
    await writeFile(
      path.join(repo, ".proser/config.json"),
      JSON.stringify({
        defaults: { provider: "mock", model: "mock" },
        review: { maxRepairPasses: 1 },
        docs: { readme: { target: "README.md", surface: "readme" } },
      }),
    );
    await writeFile(path.join(repo, "README.md"), "# Demo\n\nOld opening.\n");

    const draftText = "# Demo\n\nFirst weak line.\n\nSecond weak line.\n\nThird surviving defect.\n";
    let writerCalls = 0;
    const llm: LlmClient = {
      async complete(request) {
        const toolNames = (request.tools ?? []).map((t) => t.name);
        if (toolNames.includes("submit_draft_options")) {
          return {
            text: "",
            stopReason: "toolUse",
            toolCalls: [{
              id: "multi",
              name: "submit_draft_options",
              arguments: {
                options: [{ angle: "direct", markdown: draftText }],
              },
            }],
          };
        }
        if (toolNames.includes("submit_review")) {
          return {
            text: "",
            stopReason: "toolUse",
            toolCalls: [{
              id: "rev",
              name: "submit_review",
              arguments: {
                status: "critique",
                pillars: { altitude: 2, voice_anti_slop: 2, grounding: 3, concision: 3 },
                summary: "Three concrete defects found.",
                findings: [
                  {
                    category: "voice",
                    pillar: "voice_anti_slop",
                    section: "Intro",
                    quote: "First weak line.",
                    detail: "Opening line is vague.",
                    suggestion: "Lead with the CLI command.",
                  },
                  {
                    category: "altitude",
                    pillar: "altitude",
                    section: "Intro",
                    quote: "Second weak line.",
                    detail: "Second line repeats the first.",
                    suggestion: "Cut the repetition.",
                  },
                  {
                    category: "framing",
                    pillar: "grounding",
                    section: "Details",
                    quote: "Third surviving defect.",
                    detail: "Claim lacks a runnable example.",
                    suggestion: "Add a short terminal snippet.",
                  },
                ],
              },
            }],
          };
        }
        writerCalls += 1;
        return {
          text: writerCalls === 1 ? draftText : "# Demo\n\nSharp CLI command.\n\nThird surviving defect.\n",
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const h = createHarness();
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo, defaultDoc: "README.md", llmOverride: llm });
    const ctx = h.makeCtx(repo);
    const res = await h.tools.get("draft_doc").execute(
      "tc-rem",
      { doc: "README.md", direction: "Rewrite the intro." },
      undefined,
      undefined,
      ctx,
    );

    expect(res.details.status).toBe("ok");
    expect(res.details.remainingDefects).toHaveLength(1);
    expect(res.details.remainingDefects[0]).toMatchObject({
      section: "Details",
      quote: "Third surviving defect.",
      detail: "Claim lacks a runnable example.",
      suggestion: "Add a short terminal snippet.",
    });
    const outText = res.content[0].text;
    expect(outText).toContain("Remaining review notes on applied draft:");
    expect(outText).toContain("Third surviving defect.");
    expect(outText).toContain("Claim lacks a runnable example.");
    expect(outText).toContain("Add a short terminal snippet.");
    expect(outText).not.toContain('Remaining review notes on applied draft:\n- [Intro] "First weak line."');
  });

  it("routes writer, review, and product promotions via before_agent_start, manage_taste, and /proser-taste", async () => {
    const repo = await makeTempRepo();
    await saveShadowRubric(repo, [
      {
        id: "no-distal-those",
        title: "Keep direct your/this phrasing",
        rule: "Flag robotic distal swaps like 'those tables'.",
        target: "review",
        status: "active",
        source: "chat_critique",
        evidenceCount: 2,
        confidence: 2 / 3,
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
      {
        id: "connected-beats",
        title: "Connect short declarative beats",
        rule: "Join related clauses naturally instead of stacking clipped sentences.",
        target: "writer",
        status: "active",
        source: "chat_critique",
        evidenceCount: 2,
        confidence: 2 / 3,
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
      {
        id: "dialect-scope",
        title: "Keep SQL dialect scope open",
        rule: "Treat PostgreSQL as first-class today and SQLite as a real production backend.",
        target: "product",
        status: "active",
        source: "chat_critique",
        evidenceCount: 2,
        confidence: 2 / 3,
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
      {
        id: "readme-early-proof",
        title: "Show runnable proof early",
        rule: "Put a minimal runnable command in the first two screens.",
        target: "surface",
        surfaces: ["readme"],
        status: "active",
        source: "chat_critique",
        evidenceCount: 2,
        confidence: 2 / 3,
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
    ]);

    const fakeLlm: LlmClient = {
      async complete(req): Promise<LlmResponse> {
        if (req.role === "tasteObserver") {
          return {
            text: "",
            stopReason: "toolUse",
            toolCalls: [{
              id: "align-review",
              name: "submit_alignment",
              arguments: {
                mutations: [
                  {
                    kind: "add",
                    explicit: true,
                    entry: {
                      id: "no-license-lead",
                      title: "Keep license out of leading adjectives",
                      rule: "Flag leading adjectives like 'Apache 2.0-licensed' in opening sentences.",
                      target: "review",
                    },
                  },
                  {
                    kind: "add",
                    explicit: true,
                    entry: {
                      id: "quickstart-no-prereq-banner",
                      title: "Skip prerequisite banners",
                      rule: "Start directly with the first command instead of a prerequisites box.",
                      target: "surface",
                      surfaces: ["quickstart"],
                    },
                  },
                ],
              },
            }],
          };
        }
        return { text: "# Demo\n", toolCalls: [], stopReason: "stop" };
      },
    };

    const h = createHarness();
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo, defaultDoc: "README.md", llmOverride: fakeLlm });
    const ctx = h.makeCtx(repo);

    // Explicit review and surface promotions report their actual destination files rather than .proser/TASTE.md
    const start = await h.handlers.get("before_agent_start")![0](
      { prompt: "Never lead opening sentences with 'Apache 2.0-licensed' as an adjective, and skip prerequisite banners on quickstarts." },
      ctx,
    );
    expect(start.message?.content).toContain("Saved to .proser/REVIEW.md:");
    expect(start.message?.content).toContain("Saved to .proser/surfaces/quickstart.md:");
    expect(start.message?.content).not.toContain("Saved to .proser/TASTE.md:");
    expect(await readFile(path.join(repo, ".proser/REVIEW.md"), "utf8")).toContain("Keep license out of leading adjectives");
    expect(await readFile(path.join(repo, ".proser/surfaces/quickstart.md"), "utf8")).toContain("Skip prerequisite banners");

    // manage_taste promote omits target -> honors entry.target ("review")
    const promotedReview = await h.tools.get("manage_taste").execute(
      "mt-review",
      { action: "promote", id: "no-distal-those" },
      undefined,
      undefined,
      ctx,
    );
    expect(promotedReview.details.status).toBe("promoted");
    expect(promotedReview.details.path).toBe(path.join(repo, ".proser", "REVIEW.md"));
    expect(await readFile(path.join(repo, ".proser/REVIEW.md"), "utf8")).toContain("Keep direct your/this phrasing");

    // manage_taste promote omits target -> honors entry.target ("writer")
    const promotedWriter = await h.tools.get("manage_taste").execute(
      "mt-writer",
      { action: "promote", id: "connected-beats" },
      undefined,
      undefined,
      ctx,
    );
    expect(promotedWriter.details.status).toBe("promoted");
    expect(promotedWriter.details.path).toBe(path.join(repo, ".proser", "WRITER.md"));
    expect(await readFile(path.join(repo, ".proser/WRITER.md"), "utf8")).toContain("Connect short declarative beats");

    // manage_taste promote omits target -> honors entry.target ("surface") and entry.surfaces[0]
    const promotedSurface = await h.tools.get("manage_taste").execute(
      "mt-surface",
      { action: "promote", id: "readme-early-proof" },
      undefined,
      undefined,
      ctx,
    );
    expect(promotedSurface.details.status).toBe("promoted");
    expect(promotedSurface.details.path).toBe(path.join(repo, ".proser", "surfaces", "readme.md"));
    expect(await readFile(path.join(repo, ".proser/surfaces/readme.md"), "utf8")).toContain("Show runnable proof early");

    // /proser-taste promote accepts explicit product target (and also defaults from entry.target)
    await h.commands.get("proser-taste").handler("promote dialect-scope product", ctx);
    expect(h.notices.at(-1)).toContain(path.join(".proser", "PRODUCT.md"));
    expect(await readFile(path.join(repo, ".proser/PRODUCT.md"), "utf8")).toContain("Keep SQL dialect scope open");
  });

  it("surfaces non-blocking reviewer lintWarnings from draft_doc on passing drafts without auto-repair", async () => {
    const repo = await makeTempRepo();
    await writeFile(
      path.join(repo, ".proser/config.json"),
      JSON.stringify({
        defaults: { provider: "mock", model: "mock" },
        review: { maxRepairPasses: 1 },
        docs: { readme: { target: "README.md", surface: "readme" } },
      }),
    );
    await writeFile(path.join(repo, "README.md"), "# Demo\n\nOld opening.\n");

    const draftText = "# Demo\n\nDemo compiles your rules into SQL against those tables.\n";
    let writerCalls = 0;
    const llm: LlmClient = {
      async complete(request) {
        const toolNames = (request.tools ?? []).map((t) => t.name);
        if (toolNames.includes("submit_draft_options")) {
          return {
            text: "",
            stopReason: "toolUse",
            toolCalls: [{
              id: "multi",
              name: "submit_draft_options",
              arguments: {
                options: [{ angle: "direct", markdown: draftText }],
              },
            }],
          };
        }
        if (toolNames.includes("submit_review")) {
          return {
            text: "",
            stopReason: "toolUse",
            toolCalls: [{
              id: "rev",
              name: "submit_review",
              arguments: {
                status: "pass",
                pillars: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                summary: "Strong draft with one reviewer lint warning.",
                findings: [],
                lintWarnings: [
                  {
                    rule: "distal-backrefs",
                    section: "__lead__",
                    quote: "against those tables.",
                    detail: "Uses distal 'those tables' instead of 'your tables'.",
                    suggestion: "Replace with 'against your tables.'",
                  },
                ],
              },
            }],
          };
        }
        writerCalls += 1;
        return { text: draftText, toolCalls: [], stopReason: "stop" };
      },
    };

    const h = createHarness();
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo, defaultDoc: "README.md", llmOverride: llm });
    const ctx = h.makeCtx(repo);
    const res = await h.tools.get("draft_doc").execute(
      "tc-lint-warn",
      { doc: "README.md", direction: "Rewrite the opening." },
      undefined,
      undefined,
      ctx,
    );

    expect(res.details.status).toBe("ok");
    expect(writerCalls).toBe(0);
    expect(res.details.lintWarnings).toEqual([
      {
        rule: "distal-backrefs",
        section: "__lead__",
        quote: "against those tables.",
        detail: "Uses distal 'those tables' instead of 'your tables'.",
        suggestion: "Replace with 'against your tables.'",
      },
    ]);
    const outText = res.content[0].text;
    expect(outText).toContain("Reviewer lint warnings:");
    expect(outText).toContain("against those tables.");
    expect(outText).toContain("Replace with 'against your tables.'");
  });

  it("forwards direction to cold_blind writers and pairwise judge without a plan file, and keeps adversarial_challenger off arbitrary unconfigured models", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "proser-pi-dir-"));
    tempDirs.push(repo);
    await writeFile(path.join(repo, "README.md"), "# Demo\n\nInitial text.\n", "utf8");

    const writerRequests: LlmRequest[] = [];
    const criticRequests: LlmRequest[] = [];
    const activeModel = { id: "gemini-4-neon", provider: "google-ai-ultra", api: "google-generative-ai" as const };
    const arbitraryOtherModel = { id: "gpt-5.6-luna", provider: "openai-codex", api: "openai-responses" as const };

    const h = createHarness();
    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      defaultDoc: "README.md",
      llmOverride: {
        async complete(req): Promise<LlmResponse> {
          if (req.role === "critic") {
            criticRequests.push(req);
            if ((req.tools ?? []).some((t) => t.name === "submit_pairwise_review")) {
              return {
                text: "",
                stopReason: "toolUse",
                toolCalls: [{
                  id: "pw-dir",
                  name: "submit_pairwise_review",
                  arguments: {
                    winner: "A",
                    scoresA: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                    scoresB: { altitude: 3, voice_anti_slop: 3, grounding: 3, concision: 3 },
                    rationale: "Follows direction.",
                    remainingDefects: [],
                  },
                }],
              };
            }
            return {
              text: "",
              stopReason: "toolUse",
              toolCalls: [{
                id: "sg-dir",
                name: "submit_review",
                arguments: {
                  status: "pass",
                  pillars: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                  summary: "Good.",
                  findings: [],
                },
              }],
            };
          }
          writerRequests.push(req);
          return {
            text: `# Demo\n\nDraft variant ${writerRequests.length} for local-only validation.\n`,
            toolCalls: [],
            stopReason: "stop",
          };
        },
      },
    });

    const ctx = {
      ...h.makeCtx(repo),
      model: activeModel,
      modelRegistry: {
        find: (provider: string, id: string) =>
          provider === arbitraryOtherModel.provider && id === arbitraryOtherModel.id
            ? arbitraryOtherModel
            : undefined,
        getAvailable: () => [arbitraryOtherModel, activeModel],
        streamSimple: () => {
          throw new Error("should not call streamSimple");
        },
      },
    };

    const direction = "DIR_GUARD_TOKEN: focus strictly on local CLI usage and omit billing.";
    await h.tools.get("draft_doc").execute(
      "tc-dir-explore",
      { doc: "README.md", explore: true, direction },
      undefined,
      undefined,
      ctx,
    );

    expect(writerRequests.length).toBeGreaterThanOrEqual(4);
    for (const req of writerRequests) {
      expect(req.provider).toBe("google-ai-ultra");
      expect(req.model).toBe("gemini-4-neon");
      expect(req.messages.map((m) => m.content).join("\n")).toContain("DIR_GUARD_TOKEN");
    }
    expect(criticRequests.length).toBeGreaterThanOrEqual(1);
    for (const req of criticRequests) {
      expect(req.messages.map((m) => m.content).join("\n")).toContain("## Editorial direction for this pass");
      expect(req.messages.map((m) => m.content).join("\n")).toContain("DIR_GUARD_TOKEN");
    }
  });

  it("surfaces partial generationErrors in draft_doc output, details, and ui.notify", async () => {
    const repo = await makeTempRepo();
    let writerCalls = 0;
    const h = createHarness();
    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      defaultDoc: "README.md",
      llmOverride: {
        async complete(req): Promise<LlmResponse> {
          if (req.role === "critic") {
            return {
              text: "",
              stopReason: "toolUse",
              toolCalls: [{
                id: "sg-partial",
                name: "submit_review",
                arguments: {
                  status: "pass",
                  pillars: { altitude: 4, voice_anti_slop: 4, grounding: 4, concision: 4 },
                  summary: "Surviving draft is solid.",
                  findings: [],
                },
              }],
            };
          }
          writerCalls += 1;
          if (writerCalls >= 2) {
            throw new Error("quota exhausted on secondary attempt");
          }
          return { text: "# Demo\n\nSurviving candidate draft.\n", toolCalls: [], stopReason: "stop" };
        },
      },
    });
    const ctx = h.makeCtx(repo);
    const res = await h.tools.get("draft_doc").execute(
      "tc-partial-err",
      { doc: "README.md", direction: "Rewrite cleanly." },
      undefined,
      undefined,
      ctx,
    );

    expect(res.details.status).toBe("ok");
    expect(res.details.generationErrors.length).toBeGreaterThan(0);
    expect(res.content[0].text).toContain("Warnings / skipped:");
    expect(res.content[0].text).toContain("- Candidate generation failed: quota exhausted on secondary attempt");
    expect(res.content[0].text).not.toContain("adversarial_challenger");
    expect(res.content[0].text).not.toContain("cold_blind");
    expect(res.content[0].text).not.toContain("history_iterative");
    expect(res.content[0].text).toContain("(fell back to 1 candidate)");
    expect(h.notices.some((n) => n.includes("quota exhausted on secondary attempt"))).toBe(true);
  });

  it("attributes Alignment Coach observations to lastActiveDoc instead of an unrelated alphabetical doc when focusedDoc is unset", async () => {
    const repo = await makeTempRepo({ registerReadme: false });
    await writeFile(path.join(repo, "AGENTS.md"), "# Agents\n\nRepo agent instructions.\n", "utf8");
    await writeFile(path.join(repo, "docs-guide.md"), "# Guide\n\nActual active guide.\n", "utf8");
    const state = await loadState(repo);
    state.docs.agents = {
      target: "AGENTS.md",
      lastCompiledHash: "old-hash",
      lastCompiledAt: new Date().toISOString(),
      writerTurnCount: 2,
    };
    await saveState(repo, state);

    const coachPrompts: string[] = [];
    const h = createHarness();
    registerProserPiExtension(h.fakePi, {
      defaultRepoRoot: repo,
      llmOverride: {
        async complete(req): Promise<LlmResponse> {
          if (req.role === "tasteObserver") {
            coachPrompts.push(req.messages.map((m) => m.content).join("\n"));
            return {
              text: "",
              stopReason: "toolUse",
              toolCalls: [{
                id: "align-last-doc",
                name: "submit_alignment",
                arguments: { whisper: "Keep guide voice direct.", mutations: [] },
              }],
            };
          }
          return { text: "ok", toolCalls: [], stopReason: "stop" };
        },
      },
    });
    const ctx = h.makeCtx(repo);
    await h.tools.get("read_doc").execute("tc-read-guide", { doc: "docs-guide.md" }, undefined, undefined, ctx);
    await h.handlers.get("before_agent_start")![0](
      { prompt: "Tighten the opening of this guide." },
      ctx,
    );

    expect(coachPrompts).toHaveLength(1);
    expect(coachPrompts[0]).toContain("docs-guide.md");
    expect(coachPrompts[0]).not.toContain("Repo agent instructions.");
  });

  it("notifies once on session_start when an explicitly configured role model is unavailable in modelRegistry", async () => {
    const repo = await makeTempRepo();
    const cfg = await loadConfig(repo);
    cfg.roles.critic = { provider: "openai-codex", model: "missing-critic-model" };
    cfg.roles.writer = { model: "missing-inherited-writer" };
    await saveConfig(repo, cfg);

    const h = createHarness();
    registerProserPiExtension(h.fakePi, { defaultRepoRoot: repo, defaultDoc: "README.md" });
    const ctx = {
      ...h.makeCtx(repo),
      modelRegistry: {
        find: (provider: string, id: string) =>
          provider === "opencode" && id === "missing-inherited-writer"
            ? { provider, id, api: "google-generative-ai" as const }
            : undefined,
        getAvailable: () => [{ provider: "opencode", id: "gemini-4-neon", api: "google-generative-ai" as const }],
        streamSimple: () => {
          throw new Error("should not run");
        },
      },
    };

    await h.handlers.get("session_start")![0]({}, ctx);
    await h.handlers.get("session_start")![0]({}, ctx);

    const modelWarnings = h.notices.filter((n) => n.includes("missing-critic-model"));
    expect(modelWarnings).toHaveLength(1);
    expect(modelWarnings[0]).toContain("roles.critic");
    // Catalog-only `find` match missing from `getAvailable()` with inherited defaults.provider also warns.
    expect(modelWarnings[0]).toContain("roles.writer -> opencode/missing-inherited-writer");
  });
});

it("surfaces drift after a clean turn and deduplicates notices within each session", async () => {
  const repo = await makeTempRepo();
  const h = createHarness();
  registerProserPiExtension(h.fakePi);
  const start = h.handlers.get("before_agent_start")![0];
  const ctx = h.makeCtx(repo);
  const firstSession = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: () => "first" } };
  await start({}, firstSession);
  expect(h.notices).toEqual([]);

  await writeFile(path.join(repo, ".proser", "TASTE.md"), Array.from({ length: 4 }, (_, i) => `- **Rule ${i}:** Lead with the task.`).join("\n"));
  const changed = await start({}, firstSession);
  expect(changed.message).toMatchObject({ customType: "editorial_alignment", content: expect.stringContaining("audit_guides") });
  const repeated = await start({}, firstSession);
  expect(repeated.message?.content ?? "").not.toContain("audit_guides");
  expect(h.notices.filter(notice => notice.includes("/proser-doctor"))).toHaveLength(1);

  const secondSession = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: () => "second" } };
  expect((await start({}, secondSession)).message?.content).toContain("audit_guides");
  expect(h.notices.filter(notice => notice.includes("/proser-doctor"))).toHaveLength(2);
});

it("runs doctor checks without a model on request and dispatches a full audit from the slash command", async () => {
  const repo = await makeTempRepo();
  const h = createHarness();
  const send = vi.spyOn(h.fakePi, "sendUserMessage");
  const complete = vi.fn(async () => ({
    text: "", stopReason: "toolUse", toolCalls: [{ id: "audit", name: "submit_guide_audit", arguments: { findings: [], proposals: [] } }],
  }));
  registerProserPiExtension(h.fakePi, { llmOverride: { complete } });
  const ctx = h.makeCtx(repo);
  const audit = h.tools.get("audit_guides");
  expect(audit).toBeDefined();
  expect((await audit.execute("audit", { llm: false }, undefined, undefined, ctx)).details.proposals).toEqual([]);
  const doctor = h.commands.get("proser-doctor");
  await doctor.handler("--no-llm", ctx);
  expect(h.notices.at(-1)).toContain("Guide hygiene");
  expect(send).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
  await doctor.handler("", ctx);
  expect(send).toHaveBeenCalledWith(expect.stringContaining("audit_guides"));
  expect((await audit.execute("audit", {}, undefined, undefined, ctx)).details.auditFindings).toEqual([]);
  expect(complete).toHaveBeenCalledTimes(1);
});

 it("does not proactively warn on a soft budget alone", async () => {
  const repo = await makeTempRepo();
  await writeFile(path.join(repo, ".proser", "TASTE.md"), "word ".repeat(1601));
  const h = createHarness();
  registerProserPiExtension(h.fakePi);
  const result = await h.handlers.get("before_agent_start")![0]({}, h.makeCtx(repo));
  expect(h.notices).toEqual([]);
  expect(result.message?.content ?? "").not.toContain("audit_guides");
});
