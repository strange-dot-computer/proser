import path from "node:path";
import type { AssistantMessage, ClassifierQuestion, Context } from "@earendil-works/pi-ai";
import type { PiClassifierResultLike } from "../pi/intent-guard.js";
import { isLeadSection, spliceSection } from "../markdown/sections.js";
import type { DocConfig, DraftDispatchStrategy, LlmMessage, LlmResponse, WriterLifecycleMode } from "../types.js";
import { createSimpleDiff, readTextIfExists } from "../workspace/fs.js";
import { isShadowRubricPath, parseWriterOutput } from "./writer.js";

export const DRAFT_STRATEGIES = ["fork_only", "fork_and_fresh", "fresh_only"] as const;

export type DraftClassifier = (
  state: Record<string, unknown>,
  questions: Record<string, ClassifierQuestion>,
) => Promise<PiClassifierResultLike["answers"] | undefined>;

export function isFlagshipSurface(surface: string): boolean {
  return ["landing", "readme", "start-here"].includes(surface);
}

export async function routeDraftStrategy(input: {
  lifecycle: WriterLifecycleMode;
  surface: string;
  targetSection?: string;
  latestUserTurn: string;
  writerTurnCount: number;
  consecutiveTonalRevisions: number;
}, classify?: DraftClassifier): Promise<DraftDispatchStrategy> {
  if (input.consecutiveTonalRevisions >= 2) return "fresh_only";

  const flagshipLead = isLeadSection(input.targetSection ?? "") && isFlagshipSurface(input.surface);
  const structural = /\b(structural|restructur\w*|rethink|reorganiz\w*)\b/i.test(input.latestUserTurn);
  if (input.lifecycle === "fresh_doc" || flagshipLead || structural) return "fork_and_fresh";

  const result = await classify?.(input, {
    strategy: {
      type: "choice",
      instructions: "Select the drafting strategy for this editorial revision.",
      criteria: {
        fork_only: "Surgical polish with a stable direction.",
        fork_and_fresh: "Structural rethink or first full draft.",
        fresh_only: "Repeated reversals in tone or voice call for a fresh start.",
      },
    },
  });
  const choice = result?.strategy?.type === "choice" ? result.strategy.choice : undefined;
  return DRAFT_STRATEGIES.find((strategy) => strategy === choice) ??
    (input.lifecycle === "continue" && input.writerTurnCount > 0 ? "fork_only" : "fresh_only");
}

export async function draftsCollapsed(
  draftA: string,
  draftB: string,
  classify?: DraftClassifier,
): Promise<boolean> {
  const normalize = (draft: string) => draft.trim().replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n");
  if (normalize(draftA) === normalize(draftB)) return true;
  const result = await classify?.({ diff: createSimpleDiff(draftA, draftB, "draft.md") }, {
    substantively_different: {
      type: "bool",
      instructions: "Determine whether the drafts differ in editorial substance.",
      criteria: {
        true: "Material differences in structure, reader payoff, grounding, meaning, or voice.",
        false: "The changes are equivalent paraphrases with the same editorial effect.",
      },
    },
  });
  const answer = result?.substantively_different;
  return answer?.type === "bool" && answer.probability >= 0 && answer.probability <= 0.25;
}

type ForkTransport = {
  prefix: Context;
  complete: (context: Context) => Promise<AssistantMessage>;
} | {
  messages: LlmMessage[];
  complete: (messages: LlmMessage[]) => Promise<LlmResponse>;
};

export type ForkDraftMode = "default" | "faithful" | "challenge";

export async function runForkDrafter(params: ForkTransport & {
  repoRoot: string;
  docConfig: DocConfig;
  targetSection?: string;
  direction: string;
  mode?: ForkDraftMode;
}): Promise<ReturnType<typeof parseWriterOutput>> {
  const exemplarPath = params.docConfig.exemplar
    ? path.resolve(params.repoRoot, params.docConfig.exemplar)
    : undefined;
  if (exemplarPath && await isShadowRubricPath(params.repoRoot, exemplarPath)) {
    throw new Error("The shadow rubric cannot serve as a drafting exemplar.");
  }
  const exemplar = exemplarPath ? (await readTextIfExists(exemplarPath))?.trim() : undefined;
  const target = params.targetSection
    ? isLeadSection(params.targetSection) ? "the opening through the first H2" : `the H2 section "${params.targetSection}"`
    : "the full document";
  const modeGuidance =
    params.mode === "faithful"
      ? "Apply the requested wording from the direction below faithfully with minimal surrounding integration. Keep the proposed phrasing intact rather than rewriting it."
      : params.mode === "challenge"
        ? "The direction below contains proposed draft wording. Treat it as a baseline to beat: keep the intended meaning and locked facts, but write a stronger, tighter alternative with better cadence or house-voice alignment instead of echoing the proposed phrasing."
        : undefined;
  const content = [
    `Draft ${target} of ${params.docConfig.target} (${params.docConfig.surface} surface). Tools are disabled for this drafting pass: ignore any earlier instruction to delegate drafting and output only the finished Markdown document.`,
    modeGuidance,
    params.direction.trim(),
    ...(exemplar ? ["Voice exemplar (match tone and rhythm without copying phrasing)", exemplar] : []),
  ].filter(Boolean).join("\n\n");
  let text: string;
  if ("prefix" in params) {
    const response = await params.complete({
      ...params.prefix,
      messages: [...params.prefix.messages, { role: "user", content, timestamp: Date.now() }],
    });
    const toolCalls = response.content
      .filter((block): block is Extract<typeof block, { type: "toolCall" }> => block.type === "toolCall")
      .map((block) => block.name);
    if (response.stopReason === "error" || response.stopReason === "aborted" || toolCalls.length > 0) {
      const detail = response.errorMessage
        ?? (toolCalls.length > 0
          ? `Curator fork attempted tool call(s) (${toolCalls.join(", ")}) instead of outputting Markdown.`
          : `Curator fork stopped with stopReason="${response.stopReason}".`);
      throw new Error(detail);
    }
    text = response.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
  } else {
    const response = await params.complete([...params.messages, { role: "user", content }]);
    if (response.stopReason !== "stop" || response.toolCalls.length) {
      const detail = response.toolCalls.length > 0
        ? `Curator fork attempted tool call(s) (${response.toolCalls.map((t) => t.name).join(", ")}) instead of outputting Markdown.`
        : `Curator fork stopped with stopReason="${response.stopReason}".`;
      throw new Error(detail);
    }
    text = response.text;
  }
  const draft = parseWriterOutput(text);
  if (draft.status === "ok" && !draft.markdown) throw new Error("The Curator fork returned an empty draft.");
  return draft;
}

export function assembleForkDraft(before: string, markdown: string, targetSection?: string): string {
  return targetSection ? spliceSection(before, targetSection, markdown) : `${markdown}\n`;
}
