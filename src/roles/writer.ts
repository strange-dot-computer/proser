import path from "node:path";
import { extractSectionContext, spliceSection } from "../markdown/sections.js";
import type { DocConfig, LlmClient, ProserConfig, WriterGap } from "../types.js";
import { loadGuideFile, resolveRoleConfig } from "../workspace/config.js";
import { readTextIfExists, sha256, writeFileAtomic } from "../workspace/fs.js";
import { loadState, saveState } from "../workspace/state.js";
import { buildWriterPrompt } from "./prompts.js";

function stripOuterMarkdownFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

export type ParsedWriterOutput =
  | {
      status: "needs_info";
      gaps: WriterGap[];
    }
  | {
      status: "ok";
      markdown: string;
      gaps: WriterGap[];
    };

function normalizeGaps(raw: unknown, defaultBlocking: boolean): WriterGap[] {
  if (!Array.isArray(raw)) return [];
  const out: WriterGap[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const question = typeof obj.question === "string" ? obj.question.trim() : "";
    if (!question) continue;
    out.push({
      ...(typeof obj.section === "string" && obj.section.trim()
        ? { section: obj.section.trim() }
        : {}),
      question,
      blocking: typeof obj.blocking === "boolean" ? obj.blocking : defaultBlocking,
    });
  }
  return out;
}

export function parseWriterOutput(rawText: string): ParsedWriterOutput {
  const trimmed = rawText.trim();
  const needsInfoMatch = /^```proser-needs-info\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  if (needsInfoMatch) {
    try {
      const parsed = JSON.parse(needsInfoMatch[1].trim()) as { gaps?: unknown } | unknown[];
      const rawGaps = Array.isArray(parsed) ? parsed : parsed?.gaps;
      const gaps = normalizeGaps(rawGaps, true);
      if (gaps.length > 0) {
        return { status: "needs_info", gaps };
      }
    } catch {
      return {
        status: "needs_info",
        gaps: [
          {
            question: needsInfoMatch[1].trim() || "Writer reported missing information.",
            blocking: true,
          },
        ],
      };
    }
  }

  let body = stripOuterMarkdownFence(trimmed);
  let advisoryGaps: WriterGap[] = [];

  const advisoryRegex = /\n?<!--\s*proser:gaps\s+([\s\S]*?)\s*-->\s*$/i;
  const advisoryMatch = advisoryRegex.exec(body);
  if (advisoryMatch) {
    body = body.slice(0, advisoryMatch.index).trimEnd();
    try {
      const parsed = JSON.parse(advisoryMatch[1].trim()) as unknown;
      advisoryGaps = normalizeGaps(parsed, false);
    } catch {
      // Ignore malformed advisory gap comment
    }
  }

  return {
    status: "ok",
    markdown: body,
    gaps: advisoryGaps,
  };
}

export type WriterRunResult =
  | {
      status: "needs_info";
      before: string;
      after: string;
      gaps: WriterGap[];
    }
  | {
      status: "ok";
      before: string;
      after: string;
      gaps: WriterGap[];
    };

export async function runZeroContextWriter(params: {
  repoRoot: string;
  docSlug: string;
  docConfig: DocConfig;
  config: ProserConfig;
  mode: "full" | "section";
  targetSection?: string;
  llm: LlmClient;
}): Promise<WriterRunResult> {
  const roleCfg = resolveRoleConfig(params.config, "writer");
  const planPath = path.resolve(params.repoRoot, params.docConfig.plan);
  const targetPath = path.resolve(params.repoRoot, params.docConfig.target);

  const planContent = await readTextIfExists(planPath);
  if (!planContent) {
    throw new Error(`Plan file not found at ${params.docConfig.plan}. Run planning first.`);
  }

  const existingDoc = (await readTextIfExists(targetPath)) ?? "";
  const [exemplarContent, surfaceGuide] = await Promise.all([
    params.docConfig.exemplar
      ? readTextIfExists(path.resolve(params.repoRoot, params.docConfig.exemplar))
      : Promise.resolve(null),
    loadGuideFile(
      params.repoRoot,
      params.config.guides?.surfaces?.[params.docConfig.surface],
    ),
  ]);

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
    systemPrompt: buildWriterPrompt(params.docConfig.surface, effectiveMode, {
      surfaceGuide,
    }),
    messages: [
      {
        role: "user",
        content: userParts.join("\n\n"),
      },
    ],
    tools: [],
  });

  const parsed = parseWriterOutput(response.text);
  if (parsed.status === "needs_info") {
    return {
      status: "needs_info",
      before: existingDoc,
      after: existingDoc,
      gaps: parsed.gaps,
    };
  }

  const finalDoc =
    effectiveMode === "section" && params.targetSection
      ? spliceSection(existingDoc, params.targetSection, parsed.markdown)
      : `${parsed.markdown}\n`;

  await writeFileAtomic(targetPath, finalDoc);

  const state = await loadState(params.repoRoot);
  state.docs[params.docSlug] = {
    target: params.docConfig.target,
    lastCompiledHash: sha256(finalDoc),
    lastCompiledAt: new Date().toISOString(),
    lastPlanHash: sha256(planContent),
  };
  await saveState(params.repoRoot, state);

  return {
    status: "ok",
    before: existingDoc,
    after: finalDoc,
    gaps: parsed.gaps,
  };
}
