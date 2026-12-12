import path from "node:path";
import type {
  DocConfig,
  EditorialCritique,
  EditorialCritiqueFinding,
  LlmClient,
  ProserConfig,
} from "../types.js";
import { resolveLayeredGuides, resolveRoleConfig } from "../workspace/config.js";
import { readTextIfExists } from "../workspace/fs.js";
import { buildEditorialCriticPrompt, extractJsonBlock } from "./prompts.js";

const MAX_CRITIC_FINDINGS = 3;

export async function runEditorialCritic(params: {
  repoRoot: string;
  docConfig: DocConfig;
  config: ProserConfig;
  llm: LlmClient;
}): Promise<EditorialCritique> {
  const roleCfg = resolveRoleConfig(params.config, "critic");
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

  // Blind to Curator chat history, internal brief, and steerPrompt.
  const response = await params.llm.complete({
    role: "critic",
    provider: roleCfg.provider,
    model: roleCfg.model,
    reasoning: roleCfg.reasoning,
    systemPrompt: buildEditorialCriticPrompt(params.docConfig.surface, {
      tasteGuide: guides.taste,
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

  const parsed = extractJsonBlock<Partial<EditorialCritique>>(response.text);
  const rawFindings = Array.isArray(parsed.findings) ? parsed.findings : [];
  const findings: EditorialCritiqueFinding[] = rawFindings
    .slice(0, MAX_CRITIC_FINDINGS)
    .filter(
      (f): f is EditorialCritiqueFinding =>
        Boolean(f && typeof f.detail === "string" && f.detail.trim()),
    )
    .map((f) => ({
      category: f.category ?? "framing",
      ...(typeof f.section === "string" && f.section.trim()
        ? { section: f.section.trim() }
        : {}),
      detail: f.detail.trim(),
      suggestion: typeof f.suggestion === "string" ? f.suggestion.trim() : "",
    }));

  const status: "pass" | "critique" =
    parsed.status === "pass" || findings.length === 0 ? "pass" : "critique";

  return {
    status,
    summary:
      typeof parsed.summary === "string" && parsed.summary.trim()
        ? parsed.summary.trim()
        : status === "pass"
          ? "Draft holds up cleanly on editorial review."
          : "Editorial critic flagged high-leverage improvements.",
    findings,
  };
}
