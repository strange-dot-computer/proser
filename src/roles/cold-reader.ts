import path from "node:path";
import type {
  ColdReadVerdict,
  DocConfig,
  LlmClient,
  ProserConfig,
} from "../types.js";
import { resolveLayeredGuides, resolveRoleConfig } from "../workspace/config.js";
import { readTextIfExists } from "../workspace/fs.js";
import { buildColdReaderPrompt, extractJsonBlock } from "./prompts.js";

export async function runBlindColdReader(params: {
  repoRoot: string;
  docConfig: DocConfig;
  config: ProserConfig;
  llm: LlmClient;
}): Promise<ColdReadVerdict[]> {
  const roleCfg = resolveRoleConfig(params.config, "coldReader");
  const targetPath = path.resolve(params.repoRoot, params.docConfig.target);
  const docContent = await readTextIfExists(targetPath);
  if (!docContent) {
    throw new Error(`Target document not found at ${params.docConfig.target}.`);
  }

  const guides = await resolveLayeredGuides(
    params.repoRoot,
    params.config,
    params.docConfig.surface,
  );

  // Strictly blind: receives ONLY the rendered document, zero tools, zero plan/code context.
  const response = await params.llm.complete({
    role: "coldReader",
    provider: roleCfg.provider,
    model: roleCfg.model,
    reasoning: roleCfg.reasoning,
    systemPrompt: buildColdReaderPrompt(params.docConfig.surface, {
      reviewGuide: guides.review,
    }),
    messages: [
      {
        role: "user",
        content: docContent,
      },
    ],
    tools: [],
  });

  const parsed = extractJsonBlock<ColdReadVerdict[]>(response.text);
  return Array.isArray(parsed) ? parsed : [];
}
