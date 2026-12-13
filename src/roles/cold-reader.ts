import path from "node:path";
import type {
  ColdReadVerdict,
  DocConfig,
  LlmClient,
  ProserConfig,
} from "../types.js";
import { resolveLayeredGuides, resolveRoleConfig } from "../workspace/config.js";
import { readTextIfExists } from "../workspace/fs.js";
import { buildColdReaderPrompt } from "./prompts.js";
import { completeWithTerminalTool, SUBMIT_COLD_READ_TOOL } from "./structured-output.js";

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

  const parsed = await completeWithTerminalTool<
    ColdReadVerdict[] | { findings?: ColdReadVerdict[] }
  >({
    llm: params.llm,
    tool: SUBMIT_COLD_READ_TOOL,
    request: {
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
    },
  });

  if (Array.isArray(parsed)) return parsed;
  return Array.isArray(parsed?.findings) ? parsed.findings : [];
}
