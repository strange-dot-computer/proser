import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerProserPiExtension, type PiExtensionApiLike } from "../src/pi/extension.js";
import type { LlmClient, LlmResponse } from "../src/types.js";
import { initWorkspace } from "../src/workspace/config.js";

const tempDirs: string[] = [];

async function makeTempRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "proser-pi-ext-"));
  tempDirs.push(dir);
  await initWorkspace(dir, {
    targetDoc: "README.md",
    surface: "readme",
    provider: "opencode",
    model: "gemini-4-neon",
  });
  await writeFile(path.join(dir, "README.md"), "# Demo\n\nInitial text.\n", "utf8");
  await writeFile(path.join(dir, "TASTE.md"), "PI_TASTE_TOKEN: peer engineer.", "utf8");
  return dir;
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
    const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<any>>>();
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    let activeTools: string[] = ["read", "write", "edit", "bash"];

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

    const fakeLlm: LlmClient = {
      async complete(): Promise<LlmResponse> {
        return {
          text: "# Demo\n\nUpdated via Pi Writer dispatch.\n",
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    registerProserPiExtension(fakePi, {
      defaultRepoRoot: repo,
      defaultDoc: "README.md",
      llmOverride: fakeLlm,
    });

    const ctx = {
      cwd: repo,
      ui: {
        notify: () => {},
        setStatus: () => {},
      },
    };

    // Simulate session_start + before_agent_start
    for (const h of handlers.get("session_start") ?? []) {
      await h({}, ctx);
    }

    expect(activeTools).not.toContain("bash");
    expect(activeTools).not.toContain("edit");
    expect(activeTools).toContain("proser_read_doc");
    expect(activeTools).toContain("proser_dispatch_writer");
    expect(activeTools).toContain("proser_critique_doc");
    // Paseo delegation tool is optional and off by default unless enabled in config or /proser-paseo on
    expect(activeTools).not.toContain("proser_delegate_paseo");

    const beforeHandlers = handlers.get("before_agent_start") ?? [];
    expect(beforeHandlers.length).toBeGreaterThan(0);
    const beforeOut = await beforeHandlers[0]({ systemPrompt: "CODING AGENT PROMPT" }, ctx);
    expect(beforeOut.systemPrompt).toContain("Editorial Curator");
    expect(beforeOut.systemPrompt).toContain("PI_TASTE_TOKEN");
    expect(beforeOut.systemPrompt).toContain("Do NOT call `proser_dispatch_writer`");
    expect(beforeOut.systemPrompt).not.toContain("CODING AGENT PROMPT");

    // Enabling Paseo tool via /proser-paseo on activates proser_delegate_paseo
    await commands.get("proser-paseo").handler("on", ctx);
    expect(activeTools).toContain("proser_delegate_paseo");

    // Dispatching Writer via tool updates README.md cleanly
    const writerTool = tools.get("proser_dispatch_writer");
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
});
