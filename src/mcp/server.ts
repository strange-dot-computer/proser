import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  coldReadDocument,
  compileDocument,
  critiqueDocument,
  lintDocument,
  getWorkspaceStatus,
  planDocument,
  reviseDocument,
  verifyDocument,
} from "../engine/revise.js";
import { PiAiClient } from "../llm/pi-ai-client.js";
import type { WriterLifecycleMode } from "../types.js";

export function createProserMcpServer(defaultRepoRoot: string): McpServer {
  const server = new McpServer({
    name: "proser",
    version: "0.2.0",
  });
  const llm = new PiAiClient();

  server.tool(
    "proser_status",
    "List Proser-managed documents, optional brief status, Writer session telemetry, manual-edit drift, and latest review verdicts.",
    {
      doc: z.string().optional().describe("Optional document slug or repo-relative path."),
      cwd: z.string().optional().describe("Optional repository root directory."),
    },
    async ({ doc, cwd }) => {
      const result = await getWorkspaceStatus(cwd ?? defaultRepoRoot, doc);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    "proser_revise",
    "Run the Proser two-agent writing loop: the stateful Editorial agent steers a managed-lifecycle Writer in a clean room and returns deterministic output lint + optional review verdicts. In research_mode='host', yields researchQuestions back to the driving coding agent instead of running local code search.",
    {
      doc: z.string().describe("Document slug or repo-relative path (e.g. README.md)."),
      raw_user_feedback: z
        .string()
        .describe(
          "Verbatim user editorial feedback. Do not rewrite user tone/pacing notes into checklists.",
        ),
      verified_facts: z
        .string()
        .optional()
        .describe("Verified behavioral facts or answers to prior researchQuestions from the host coding agent."),
      research_mode: z
        .enum(["host", "local", "auto"])
        .optional()
        .describe("Use 'host' to yield mechanical codebase questions back to the driving coding agent."),
      writer_lifecycle: z
        .enum(["continue", "fresh", "clean_slate", "section"])
        .optional()
        .describe("Optional override forcing Writer session continuation or fresh rotation."),
      target_section: z
        .string()
        .optional()
        .describe("H2 heading to synthesize fresh when resetting a single section."),
      init_mode: z
        .enum(["adopt", "fresh"])
        .optional()
        .describe("Initial posture when no brief exists yet."),
      run_verify: z.boolean().optional().describe("Run Factual Verifier after writing (non-blocking by default)."),
      run_cold_read: z.boolean().optional().describe("Run Blind Cold-Reader after writing (non-blocking by default)."),
      auto_repair: z.boolean().optional().describe("Opt in to 1 bounded factual auto-repair cycle when run_verify is enabled."),
      provider: z.string().optional().describe("Provider ID when not configured in .proser/config.json."),
      model: z.string().optional().describe("Model ID when not configured in .proser/config.json."),
      cwd: z.string().optional().describe("Optional repository root directory."),
    },
    async ({
      doc,
      raw_user_feedback,
      verified_facts,
      research_mode,
      writer_lifecycle,
      target_section,
      init_mode,
      run_verify,
      run_cold_read,
      auto_repair,
      provider,
      model,
      cwd,
    }) => {
      const result = await reviseDocument({
        repoRoot: cwd ?? defaultRepoRoot,
        doc,
        rawUserFeedback: raw_user_feedback,
        verifiedFacts: verified_facts,
        researchMode: research_mode,
        lifecycleOverride: writer_lifecycle,
        targetSectionOverride: target_section,
        initMode: init_mode,
        runVerify: run_verify,
        runColdRead: run_cold_read,
        autoRepair: auto_repair,
        provider,
        model,
        llm,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    "proser_plan",
    "Run the stateful Editorial agent without invoking the Writer yet.",
    {
      doc: z.string().describe("Document slug or repo-relative path."),
      raw_user_feedback: z.string().describe("Verbatim user editorial feedback."),
      verified_facts: z.string().optional().describe("Optional verified behavioral facts."),
      research_mode: z.enum(["host", "local", "auto"]).optional(),
      init_mode: z.enum(["adopt", "fresh"]).optional(),
      provider: z.string().optional(),
      model: z.string().optional(),
      cwd: z.string().optional(),
    },
    async ({
      doc,
      raw_user_feedback,
      verified_facts,
      research_mode,
      init_mode,
      provider,
      model,
      cwd,
    }) => {
      const result = await planDocument({
        repoRoot: cwd ?? defaultRepoRoot,
        doc,
        rawUserFeedback: raw_user_feedback,
        verifiedFacts: verified_facts,
        researchMode: research_mode,
        initMode: init_mode,
        provider,
        model,
        llm,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    "proser_compile",
    "Invoke the clean-room Writing Agent directly (continuing its active session or rotating fresh).",
    {
      doc: z.string().describe("Document slug or repo-relative path."),
      writer_lifecycle: z
        .enum(["continue", "fresh", "clean_slate", "section"])
        .optional()
        .describe("Writer lifecycle mode (default: fresh anchored)."),
      target_section: z.string().optional().describe("H2 heading when writer_lifecycle is section."),
      steer_prompt: z.string().optional().describe("Forward-looking editorial direction for this pass."),
      background: z.string().optional().describe("Verified background facts for the Writer."),
      peer_docs: z.array(z.string()).optional().describe("Repo-relative peer doc paths to include."),
      provider: z.string().optional(),
      model: z.string().optional(),
      cwd: z.string().optional(),
    },
    async ({
      doc,
      writer_lifecycle,
      target_section,
      steer_prompt,
      background,
      peer_docs,
      provider,
      model,
      cwd,
    }) => {
      let lifecycle: WriterLifecycleMode = target_section ? "fresh_section" : "fresh_doc";
      let anchored = true;
      if (writer_lifecycle === "continue") lifecycle = "continue";
      if (writer_lifecycle === "clean_slate") {
        lifecycle = "fresh_doc";
        anchored = false;
      }
      if (writer_lifecycle === "section") lifecycle = "fresh_section";

      const result = await compileDocument({
        repoRoot: cwd ?? defaultRepoRoot,
        doc,
        lifecycle,
        anchored,
        targetSection: target_section,
        steerPrompt: steer_prompt,
        background,
        peerDocs: peer_docs,
        provider,
        model,
        llm,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    "proser_verify",
    "Run the read-only Factual Verifier against <doc>.md and the repository.",
    {
      doc: z.string().describe("Document slug or repo-relative path."),
      provider: z.string().optional(),
      model: z.string().optional(),
      cwd: z.string().optional(),
    },
    async ({ doc, provider, model, cwd }) => {
      const result = await verifyDocument({
        repoRoot: cwd ?? defaultRepoRoot,
        doc,
        provider,
        model,
        llm,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    "proser_cold_read",
    "Run the Blind Cold-Reader Critic on <doc>.md (brief-blind and code-blind).",
    {
      doc: z.string().describe("Document slug or repo-relative path."),
      provider: z.string().optional(),
      model: z.string().optional(),
      cwd: z.string().optional(),
    },
    async ({ doc, provider, model, cwd }) => {
      const result = await coldReadDocument({
        repoRoot: cwd ?? defaultRepoRoot,
        doc,
        provider,
        model,
        llm,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    "proser_critique",
    "Run a 3rd-party senior editorial critic on <doc>.md (blind to Editorial agent chat history and brief; max 3 high-leverage findings).",
    {
      doc: z.string().describe("Document slug or repo-relative path."),
      provider: z.string().optional(),
      model: z.string().optional(),
      cwd: z.string().optional(),
    },
    async ({ doc, provider, model, cwd }) => {
      const result = await critiqueDocument({
        repoRoot: cwd ?? defaultRepoRoot,
        doc,
        provider,
        model,
        llm,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    "proser_lint",
    "Run read-only prose lint checks on a document.",
    { doc: z.string(), provider: z.string().optional(), model: z.string().optional(), cwd: z.string().optional() },
    async ({ doc, provider, model, cwd }) => ({
      content: [{ type: "text", text: JSON.stringify(await lintDocument({ repoRoot: cwd ?? defaultRepoRoot, doc, provider, model, llm }), null, 2) }],
    }),
  );

  return server;
}

export async function startMcpStdioServer(repoRoot: string): Promise<void> {
  const server = createProserMcpServer(repoRoot);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
