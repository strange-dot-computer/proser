import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  coldReadDocument,
  compileDocument,
  getWorkspaceStatus,
  planDocument,
  reviseDocument,
  verifyDocument,
} from "../engine/revise.js";
import { PiAiClient } from "../llm/pi-ai-client.js";

export function createProserMcpServer(defaultRepoRoot: string): McpServer {
  const server = new McpServer({
    name: "proser",
    version: "0.1.0",
  });
  const llm = new PiAiClient();

  server.tool(
    "proser_status",
    "List Proser-managed documents, plan status, last compile timestamps, manual-edit drift, and latest verdicts.",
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
    "Run the full Proser revision loop: update the document plan from verbatim user feedback, compile prose in a zero-context Writer pass, and run Factual Verifier + Blind Cold-Reader.",
    {
      doc: z.string().describe("Document slug or repo-relative path (e.g. README.md)."),
      raw_user_feedback: z
        .string()
        .describe("Verbatim user editorial feedback. Do not rewrite user tone/pacing notes into checklists."),
      verified_facts: z
        .string()
        .optional()
        .describe("Optional high-level verified behavioral changes from recent code work."),
      init_mode: z
        .enum(["adopt", "fresh"])
        .optional()
        .describe("When no plan exists yet: adopt preserves an existing doc's structure/anchors; fresh drafts from scratch."),
      mode: z
        .enum(["full", "section"])
        .optional()
        .describe("Optional compile mode override."),
      target_section: z
        .string()
        .optional()
        .describe("Exact H2 heading to synthesize when mode is section."),
      skip_verify: z.boolean().optional().describe("Skip post-compile Verifier and Cold-Reader."),
      provider: z.string().optional().describe("Provider ID when not configured in .proser/config.json."),
      model: z.string().optional().describe("Model ID when not configured in .proser/config.json."),
      cwd: z.string().optional().describe("Optional repository root directory."),
    },
    async ({ doc, raw_user_feedback, verified_facts, init_mode, mode, target_section, skip_verify, provider, model, cwd }) => {
      const result = await reviseDocument({
        repoRoot: cwd ?? defaultRepoRoot,
        doc,
        rawUserFeedback: raw_user_feedback,
        verifiedFacts: verified_facts,
        initMode: init_mode,
        modeOverride: mode,
        targetSectionOverride: target_section,
        skipVerify: skip_verify,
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
    "Update <doc>.plan.md via the stateful Editorial Planner without compiling <doc>.md yet.",
    {
      doc: z.string().describe("Document slug or repo-relative path."),
      raw_user_feedback: z.string().describe("Verbatim user editorial feedback."),
      verified_facts: z.string().optional().describe("Optional verified behavioral deltas."),
      init_mode: z.enum(["adopt", "fresh"]).optional().describe("Initial plan mode when no plan exists yet."),
      provider: z.string().optional().describe("Provider ID when not configured in .proser/config.json."),
      model: z.string().optional().describe("Model ID when not configured in .proser/config.json."),
      cwd: z.string().optional().describe("Optional repository root directory."),
    },
    async ({ doc, raw_user_feedback, verified_facts, init_mode, provider, model, cwd }) => {
      const result = await planDocument({
        repoRoot: cwd ?? defaultRepoRoot,
        doc,
        rawUserFeedback: raw_user_feedback,
        verifiedFacts: verified_facts,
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
    "Compile <doc>.md from its current <doc>.plan.md using the stateless Zero-Context Writer.",
    {
      doc: z.string().describe("Document slug or repo-relative path."),
      mode: z.enum(["full", "section"]).optional().describe("Compile mode (default: full)."),
      target_section: z.string().optional().describe("Exact H2 heading when mode is section."),
      provider: z.string().optional().describe("Provider ID when not configured in .proser/config.json."),
      model: z.string().optional().describe("Model ID when not configured in .proser/config.json."),
      cwd: z.string().optional().describe("Optional repository root directory."),
    },
    async ({ doc, mode, target_section, provider, model, cwd }) => {
      const result = await compileDocument({
        repoRoot: cwd ?? defaultRepoRoot,
        doc,
        mode,
        targetSection: target_section,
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
      provider: z.string().optional().describe("Provider ID when not configured in .proser/config.json."),
      model: z.string().optional().describe("Model ID when not configured in .proser/config.json."),
      cwd: z.string().optional().describe("Optional repository root directory."),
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
    "Run the Blind Cold-Reader Critic on <doc>.md (plan-blind and code-blind).",
    {
      doc: z.string().describe("Document slug or repo-relative path."),
      provider: z.string().optional().describe("Provider ID when not configured in .proser/config.json."),
      model: z.string().optional().describe("Model ID when not configured in .proser/config.json."),
      cwd: z.string().optional().describe("Optional repository root directory."),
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

  return server;
}

export async function startMcpStdioServer(repoRoot: string): Promise<void> {
  const server = createProserMcpServer(repoRoot);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
