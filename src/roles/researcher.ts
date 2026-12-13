import type {
  FactCard,
  LlmClient,
  LlmMessage,
  ProserConfig,
  ScanSnapshot,
} from "../types.js";
import { resolveRoleConfig } from "../workspace/config.js";
import { upsertFactCard } from "../workspace/state.js";
import { buildResearcherPrompt } from "./prompts.js";
import { executeReadOnlyRepoTool, READ_ONLY_REPO_TOOLS } from "./repo-tools.js";
import {
  findTerminalToolCall,
  SUBMIT_FACT_CARD_TOOL,
  tryExtractJsonBlock,
} from "./structured-output.js";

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

  const toFactCard = (parsed: {
    id?: string;
    question?: string;
    answer?: string;
    userFacingSnippet?: string;
    provenance?: string[];
  }): FactCard => ({
    id:
      parsed.id ||
      params.question
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) ||
      "fact",
    question: parsed.question ?? params.question,
    answer: parsed.answer ?? "",
    ...(parsed.userFacingSnippet ? { userFacingSnippet: parsed.userFacingSnippet } : {}),
    provenance: Array.isArray(parsed.provenance) ? parsed.provenance : [],
    commitSha: params.scan?.gitHead ?? null,
    updatedAt: new Date().toISOString(),
  });

  const researchTools = [...READ_ONLY_REPO_TOOLS, SUBMIT_FACT_CARD_TOOL];

  for (let step = 0; step < MAX_RESEARCH_STEPS; step++) {
    const response = await params.llm.complete({
      role: "researcher",
      provider: roleCfg.provider,
      model: roleCfg.model,
      reasoning: roleCfg.reasoning,
      systemPrompt: buildResearcherPrompt(),
      messages,
      tools: researchTools,
    });

    const submitted = findTerminalToolCall(response.toolCalls, SUBMIT_FACT_CARD_TOOL.name);
    if (submitted) {
      const card = toFactCard(submitted.arguments as {
        id?: string;
        question?: string;
        answer?: string;
        userFacingSnippet?: string;
        provenance?: string[];
      });
      await upsertFactCard(params.repoRoot, params.docSlug, card);
      return card;
    }

    if (response.toolCalls.length === 0) {
      const parsed = tryExtractJsonBlock<{
        id?: string;
        question?: string;
        answer: string;
        userFacingSnippet?: string;
        provenance?: string[];
      }>(response.text);
      if (parsed.ok) {
        const card = toFactCard(parsed.value);
        await upsertFactCard(params.repoRoot, params.docSlug, card);
        return card;
      }
      messages.push(
        { role: "assistant", content: response.text },
        { role: "user", content: `Call \`${SUBMIT_FACT_CARD_TOOL.name}\` with your verified findings.` },
      );
      continue;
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

  // Step budget exhausted: force a final synthesis turn using only the terminal submit tool.
  messages.push({
    role: "user",
    content: `Tool-call budget reached. Call \`${SUBMIT_FACT_CARD_TOOL.name}\` now based on the evidence you already inspected.`,
  });
  const finalResponse = await params.llm.complete({
    role: "researcher",
    provider: roleCfg.provider,
    model: roleCfg.model,
    reasoning: roleCfg.reasoning,
    systemPrompt: buildResearcherPrompt(),
    messages,
    tools: [SUBMIT_FACT_CARD_TOOL],
  });
  const finalSubmitted = findTerminalToolCall(finalResponse.toolCalls, SUBMIT_FACT_CARD_TOOL.name);
  const parsed = finalSubmitted
    ? (finalSubmitted.arguments as {
        id?: string;
        question?: string;
        answer?: string;
        userFacingSnippet?: string;
        provenance?: string[];
      })
    : (() => {
        const res = tryExtractJsonBlock<{
          id?: string;
          question?: string;
          answer: string;
          userFacingSnippet?: string;
          provenance?: string[];
        }>(finalResponse.text);
        if (!res.ok) throw res.error;
        return res.value;
      })();

  const card = toFactCard(parsed);
  await upsertFactCard(params.repoRoot, params.docSlug, card);
  return card;
}
