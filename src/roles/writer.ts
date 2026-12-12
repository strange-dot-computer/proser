import path from "node:path";
import { extractSectionContext, spliceSection } from "../markdown/sections.js";
import type { DocConfig, LlmClient, ProserConfig } from "../types.js";
import { resolveRoleConfig } from "../workspace/config.js";
import { readTextIfExists, sha256, writeFileAtomic } from "../workspace/fs.js";
import { loadState, saveState } from "../workspace/state.js";
import { buildWriterPrompt } from "./prompts.js";

function stripOuterMarkdownFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

export async function runZeroContextWriter(params: {
  repoRoot: string;
  docSlug: string;
  docConfig: DocConfig;
  config: ProserConfig;
  mode: "full" | "section";
  targetSection?: string;
  llm: LlmClient;
}): Promise<{ before: string; after: string }> {
  const roleCfg = resolveRoleConfig(params.config, "writer");
  const planPath = path.resolve(params.repoRoot, params.docConfig.plan);
  const targetPath = path.resolve(params.repoRoot, params.docConfig.target);

  const planContent = await readTextIfExists(planPath);
  if (!planContent) {
    throw new Error(`Plan file not found at ${params.docConfig.plan}. Run planning first.`);
  }

  const existingDoc = (await readTextIfExists(targetPath)) ?? "";
  const exemplarContent = params.docConfig.exemplar
    ? await readTextIfExists(path.resolve(params.repoRoot, params.docConfig.exemplar))
    : null;

  const effectiveMode: "full" | "section" =
    params.mode === "section" && params.targetSection && existingDoc.trim().length > 0
      ? "section"
      : "full";

  const userParts: string[] = [
    "=== DOCUMENT PLAN ===",
    planContent.trim(),
  ];

  if (exemplarContent) {
    userParts.push("=== VOICE EXEMPLAR (STYLE REFERENCE ONLY) ===", exemplarContent.trim());
  }

  if (effectiveMode === "section" && params.targetSection) {
    const ctx = extractSectionContext(existingDoc, params.targetSection);
    userParts.push(
      `=== TARGET SECTION TO SYNTHESIZE FRESH ===\n## ${ctx.targetHeading}`,
    );
    if (ctx.before) {
      userParts.push(
        "=== FROZEN PRECEDING SECTIONS (READ-ONLY CONTEXT) ===",
        ctx.before,
      );
    }
    if (ctx.after) {
      userParts.push(
        "=== FROZEN FOLLOWING SECTIONS (READ-ONLY CONTEXT) ===",
        ctx.after,
      );
    }
  }

  // Strict Writer amnesia: ephemeral single-turn completion, zero tools, zero chat history.
  const response = await params.llm.complete({
    role: "writer",
    provider: roleCfg.provider,
    model: roleCfg.model,
    reasoning: roleCfg.reasoning,
    systemPrompt: buildWriterPrompt(params.docConfig.surface, effectiveMode),
    messages: [
      {
        role: "user",
        content: userParts.join("\n\n"),
      },
    ],
    tools: [],
  });

  const synthesized = stripOuterMarkdownFence(response.text);
  const finalDoc =
    effectiveMode === "section" && params.targetSection
      ? spliceSection(existingDoc, params.targetSection, synthesized)
      : `${synthesized}\n`;

  await writeFileAtomic(targetPath, finalDoc);

  const state = await loadState(params.repoRoot);
  state.docs[params.docSlug] = {
    target: params.docConfig.target,
    lastCompiledHash: sha256(finalDoc),
    lastCompiledAt: new Date().toISOString(),
    lastPlanHash: sha256(planContent),
  };
  await saveState(params.repoRoot, state);

  return { before: existingDoc, after: finalDoc };
}
