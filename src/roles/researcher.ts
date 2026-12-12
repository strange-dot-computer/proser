import type {
  FactCard,
  LlmClient,
  LlmMessage,
  ProserConfig,
  ScanSnapshot,
} from "../types.js";
import { resolveRoleConfig } from "../workspace/config.js";
import { upsertFactCard } from "../workspace/state.js";
import { buildResearcherPrompt, extractJsonBlock } from "./prompts.js";
import { executeReadOnlyRepoTool, READ_ONLY_REPO_TOOLS } from "./repo-tools.js";

const MAX_RESEARCH_STEPS = 8;

export async function runCodeResearcher(params: {
  repoRoot: string;
  docSlug: string;
  question: string;
  config: ProserConfig;
  scan: ScanSnapshot | null;
  llm: LlmClient;
}): Promise<FactCard> {
  const roleCfg = resolveRoleConfig(params.config, "researcher");
  const messages: LlmMessage[] = [
    {
      role: "user",
      content: [
        `Question: ${params.question}`,
        params.scan
          ? `Static scan context:\n${JSON.stringify(
              {
                gitHead: params.scan.gitHead,
                packageMeta: params.scan.packageMeta,
                markdownDocs: params.scan.markdownDocs.map((d) => d.path),
              },
              null,
              2,
            )}`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    },
  ];

  for (let step = 0; step < MAX_RESEARCH_STEPS; step++) {
    const response = await params.llm.complete({
      role: "researcher",
      provider: roleCfg.provider,
      model: roleCfg.model,
      reasoning: roleCfg.reasoning,
      systemPrompt: buildResearcherPrompt(),
      messages,
      tools: READ_ONLY_REPO_TOOLS,
    });

    if (response.toolCalls.length === 0) {
      const parsed = extractJsonBlock<{
        id?: string;
        question?: string;
        answer: string;
        userFacingSnippet?: string;
        provenance?: string[];
      }>(response.text);

      const card: FactCard = {
        id:
          parsed.id ||
          params.question
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 40) ||
          "fact",
        question: parsed.question ?? params.question,
        answer: parsed.answer,
        ...(parsed.userFacingSnippet
          ? { userFacingSnippet: parsed.userFacingSnippet }
          : {}),
        provenance: Array.isArray(parsed.provenance) ? parsed.provenance : [],
        commitSha: params.scan?.gitHead ?? null,
        updatedAt: new Date().toISOString(),
      };

      await upsertFactCard(params.repoRoot, params.docSlug, card);
      return card;
    }

    messages.push({
      role: "assistant",
      content: response.text,
      toolCalls: response.toolCalls,
    });

    for (const tc of response.toolCalls) {
      let output: string;
      let isError = false;
      try {
        output = await executeReadOnlyRepoTool(params.repoRoot, tc.name, tc.arguments);
      } catch (err: unknown) {
        output = `Error: ${err instanceof Error ? err.message : String(err)}`;
        isError = true;
      }
      messages.push({
        role: "toolResult",
        toolCallId: tc.id,
        toolName: tc.name,
        content: output,
        isError,
      });
    }
  }

  // Step budget exhausted: force a final no-tools synthesis turn from gathered evidence.
  messages.push({
    role: "user",
    content:
      "Tool-call budget reached. Return ONLY the final JSON fact card object now based on what you already inspected.",
  });
  const finalResponse = await params.llm.complete({
    role: "researcher",
    provider: roleCfg.provider,
    model: roleCfg.model,
    reasoning: roleCfg.reasoning,
    systemPrompt: buildResearcherPrompt(),
    messages,
    tools: [],
  });
  const parsed = extractJsonBlock<{
    id?: string;
    question?: string;
    answer: string;
    userFacingSnippet?: string;
    provenance?: string[];
  }>(finalResponse.text);

  const card: FactCard = {
    id:
      parsed.id ||
      params.question
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) ||
      "fact",
    question: parsed.question ?? params.question,
    answer: parsed.answer,
    ...(parsed.userFacingSnippet ? { userFacingSnippet: parsed.userFacingSnippet } : {}),
    provenance: Array.isArray(parsed.provenance) ? parsed.provenance : [],
    commitSha: params.scan?.gitHead ?? null,
    updatedAt: new Date().toISOString(),
  };

  await upsertFactCard(params.repoRoot, params.docSlug, card);
  return card;
}
