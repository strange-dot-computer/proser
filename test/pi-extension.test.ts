import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerProserPiExtension, type PiExtensionApiLike } from "../src/pi/extension.js";
import type { LlmClient, LlmRequest, LlmResponse } from "../src/types.js";
import { initWorkspace } from "../src/workspace/config.js";
import { loadState } from "../src/workspace/state.js";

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
  };

  return {
    fakePi,
    handlers,
    tools,
    commands,
    getActiveTools: () => activeTools,
    statuses,
    notices,
    makeCtx(repo: string) {
      return {
        cwd: repo,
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
  it("replaces coding-agent system prompt with conversational Curator prompt, gates optional Paseo tool, and dispatches Writer on demand", async () => {
    const repo = await makeTempRepo();
    const h = createHarness();

    const fakeLlm: LlmClient = {
      async complete(): Promise<LlmResponse> {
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

    expect(h.getActiveTools()).not.toContain("bash");
    expect(h.getActiveTools()).not.toContain("edit");
    expect(h.getActiveTools()).toContain("proser_list_docs");
    expect(h.getActiveTools()).toContain("proser_read_doc");
    expect(h.getActiveTools()).toContain("proser_dispatch_writer");
    expect(h.getActiveTools()).toContain("proser_critique_doc");
    expect(h.getActiveTools()).not.toContain("proser_delegate_paseo");

    const beforeHandlers = h.handlers.get("before_agent_start") ?? [];
    expect(beforeHandlers.length).toBeGreaterThan(0);
    const beforeOut = await beforeHandlers[0]({ systemPrompt: "CODING AGENT PROMPT" }, ctx);
    expect(beforeOut.systemPrompt).toContain("Editorial Curator");
    expect(beforeOut.systemPrompt).toContain("PI_TASTE_TOKEN");
    expect(beforeOut.systemPrompt).toContain("Do NOT call `proser_dispatch_writer`");
    expect(beforeOut.systemPrompt).not.toContain("CODING AGENT PROMPT");

    await h.commands.get("proser-paseo").handler("on", ctx);
    expect(h.getActiveTools()).toContain("proser_delegate_paseo");

    const writerTool = h.tools.get("proser_dispatch_writer");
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

  it("starts workspace-wide with no upfront doc, discovers all docs via proser_list_docs, and coordinates multi-doc Writer sessions independently", async () => {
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
        if (req.role === "researcher") {
          return {
            text: JSON.stringify({
              question: "What ports does the server listen on?",
              answer: "Port 8080 by default.",
              evidence: ["src/server.ts"],
              confidence: "high",
            }),
            toolCalls: [],
            stopReason: "stop",
          };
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
    expect(beforeOut.systemPrompt).toContain("proser_list_docs");
    expect(beforeOut.systemPrompt).toContain("README.md");
    expect(beforeOut.systemPrompt).toContain("docs/getting-started.md");
    expect(beforeOut.systemPrompt).toContain("docs/deployment.md");
    expect(beforeOut.systemPrompt).not.toContain('collaborating directly with the author on "README.md"');

    // proser_list_docs returns all workspace markdown docs and excludes Proser guidance files like TASTE.md
    const listRes = await h.tools.get("proser_list_docs").execute("tc-list", {}, undefined, undefined, ctx);
    const listedDocs = listRes.details?.docs as Array<{ path: string; surface: string }>;
    expect(listedDocs.map((d) => d.path)).toEqual([
      "README.md",
      "docs/deployment.md",
      "docs/getting-started.md",
    ]);
    expect(listedDocs.find((d) => d.path === "docs/getting-started.md")?.surface).toBe("quickstart");
    expect(listedDocs.find((d) => d.path === "README.md")?.surface).toBe("readme");

    // Calling a doc-scoped tool without doc when unfocused returns guidance instead of silently hitting README.md
    const unfocusedRead = await h.tools.get("proser_read_doc").execute("tc-no-doc", {}, undefined, undefined, ctx);
    expect(unfocusedRead.content[0].text).toContain("Specify `doc`");
    expect(unfocusedRead.content[0].text).toContain("docs/getting-started.md");

    // Workspace-wide code investigation works without specifying a doc
    const invRes = await h.tools.get("proser_investigate_code").execute(
      "tc-inv",
      { question: "What ports does the server listen on?" },
      undefined,
      undefined,
      ctx,
    );
    expect(invRes.content[0].text).toContain("Port 8080");

    // Dispatch Writer for two different docs in the same conversation
    await h.tools.get("proser_dispatch_writer").execute(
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
    await h.tools.get("proser_dispatch_writer").execute(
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
});
