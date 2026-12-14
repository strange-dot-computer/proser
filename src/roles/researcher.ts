import type {
  FactCard,
  LlmClient,
  LlmMessage,
  PiDelegationModel,
  ProserConfig,
  ScanSnapshot,
} from "../types.js";
import { resolveRoleConfig } from "../workspace/config.js";
import { createFactCard, upsertFactCard } from "../workspace/state.js";
import { buildResearcherPrompt } from "./prompts.js";
import { executeReadOnlyRepoTool, READ_ONLY_REPO_TOOLS } from "./repo-tools.js";

const MAX_RESEARCH_STEPS = 8;

export async function runCodeResearcher(params: {
  repoRoot: string;
  docSlug: string;
  question: string;
  config: ProserConfig;
  scan: ScanSnapshot | null;
  llm: LlmClient;
  modelOverride?: PiDelegationModel;
}): Promise<FactCard> {
  const { config, modelOverride } = params;
  const researcher = config.roles.researcher;
  const thinking = modelOverride?.thinking;
  const roleCfg = resolveRoleConfig({
    ...config,
    roles: {
      ...config.roles,
      researcher: {
        provider: modelOverride?.provider ?? researcher?.provider,
        model: modelOverride?.model ?? researcher?.model,
        reasoning: thinking === "none" || thinking === "low" || thinking === "medium" || thinking === "high"
          ? thinking
          : researcher?.reasoning,
      },
    },
  }, "researcher");
  const messages: LlmMessage[] = [
    {
      role: "user",
      content: [
        params.question,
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

  const inspected = new Set<string>();
  const finish = async (text: string) => {
    const answer = text.trim();
    if (!answer) throw new Error("Built-in exploration completed without an assistant reply.");
    const card = createFactCard(params.question, answer, [...inspected], params.scan?.gitHead ?? null);
    await upsertFactCard(params.repoRoot, params.docSlug, card);
    return card;
  };

  const complete = (tools?: typeof READ_ONLY_REPO_TOOLS) => params.llm.complete({
    role: "researcher",
    provider: roleCfg.provider,
    model: roleCfg.model,
    reasoning: roleCfg.reasoning,
    systemPrompt: buildResearcherPrompt(),
    messages,
    tools,
  });

  for (let step = 0; step < MAX_RESEARCH_STEPS; step++) {
    const response = await complete(READ_ONLY_REPO_TOOLS);
    if (response.toolCalls.length === 0) return finish(response.text);

    messages.push({
      role: "assistant",
      content: response.text,
      toolCalls: response.toolCalls,
    });

    for (const tc of response.toolCalls) {
      let output: string;
      let isError = false;
      try {
        output = await executeReadOnlyRepoTool(params.repoRoot, tc.name, tc.arguments, inspected);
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

  messages.push({
    role: "user",
    content: "Tool-call budget reached. Reply in Markdown based on the evidence you already inspected.",
  });
  return finish((await complete()).text);
}
