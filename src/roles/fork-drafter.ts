import path from "node:path";
import type { AssistantMessage, ClassifierQuestion, Context } from "@earendil-works/pi-ai";
import type { PiClassifierResultLike } from "../pi/intent-guard.js";
import { markdownBodyLines, extractSectionContext, extractSpanContext, extractBlockContext, spliceBlock, isLeadSection, spliceSection, spliceSpan } from "../markdown/sections.js";
import type { DocConfig, LlmMessage, LlmResponse, ProserConfig, WriterLifecycleMode } from "../types.js";
import { createDefaultConfig, resolveLayeredGuides } from "../workspace/config.js";
import { createSimpleDiff, readTextIfExists } from "../workspace/fs.js";
import { parseWriterOutput } from "./writer.js";

export type DraftClassifier = (
  state: Record<string, unknown>,
  questions: Record<string, ClassifierQuestion>,
) => Promise<PiClassifierResultLike["answers"] | undefined>;

export function isFlagshipSurface(surface: string): boolean {
  return ["landing", "readme", "start-here"].includes(surface);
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

function readPrefixGuides(systemText: string): Map<string, string> {
  const lines = systemText.split("\n");
  const boundaries = [...markdownBodyLines(systemText)].filter(({ text, fenced }) => !fenced &&
    /^(?:## (?:Product context|Style and voice|Editorial planning|Editorial guidance)\s*$|Optional editorial brief \()/u.test(text));
  return new Map(boundaries.map(({ text, line }, index) => [
    text.trimEnd(),
    lines.slice(line, (boundaries[index + 1]?.line ?? lines.length + 1) - 1).join("\n").trim(),
  ]));
}

export async function runForkDrafter(params: ForkTransport & {
  repoRoot: string;
  config?: ProserConfig;
  docConfig: DocConfig;
  targetSection?: string;
  direction: string;
  background?: string;
  targetSpan?: string;
  targetBlock?: string;
  mode?: ForkDraftMode;
}): Promise<ReturnType<typeof parseWriterOutput>> {
  const guides = await resolveLayeredGuides(
    params.repoRoot,
    params.config ?? createDefaultConfig(),
    params.docConfig.surface,
  );
  const target = (params.targetBlock || params.targetSpan) ? "the exact target passage" : params.targetSection
    ? isLeadSection(params.targetSection) ? "the opening through the first H2" : `the section "${params.targetSection}"`
    : "the full document";
  const modeGuidance =
    params.mode === "faithful"
      ? "Apply the requested wording from the editorial direction below faithfully with minimal surrounding integration. Keep the proposed phrasing intact rather than rewriting it."
      : params.mode === "challenge"
        ? "The editorial direction below contains proposed draft wording. Treat it as a baseline to beat: keep the intended meaning and locked facts, but write a stronger, tighter alternative with better cadence or house-voice alignment instead of echoing the proposed phrasing."
        : undefined;
  const current = params.targetBlock || params.targetSpan || params.targetSection ? await readTextIfExists(path.resolve(params.repoRoot, params.docConfig.target)) ?? "" : "";
  const spanContext = params.targetBlock ? extractBlockContext(current, params.targetBlock) : params.targetSpan ? extractSpanContext(current, params.targetSpan) : undefined;
  const sectionContext = params.targetSection ? extractSectionContext(current, params.targetSection) : undefined;
  const head = "prefix" in params ? params.prefix.messages[0] : undefined;
  const systemText = head?.role === "system"
    ? typeof head.content === "string" ? head.content : head.content.map((block) => block.text).join("\n")
    : "";
  const prefixGuides = readPrefixGuides(systemText);
  const taste = guides.taste?.trim() !== prefixGuides.get("## Style and voice") ? guides.taste : undefined;
  const product = guides.product?.trim() !== prefixGuides.get("## Product context") ? guides.product : undefined;
  const content = [
    `Editorial handoff for Writer pass: treat the conversation above as settled background and execute the editorial direction below for ${target} of ${params.docConfig.target} (${params.docConfig.surface} surface). Output only the finished Markdown document with no meta-commentary or tool calls.`,
    modeGuidance,
    ...(params.background ? ["## Draft context\n" + params.background] : []),
    ...(spanContext ? ["Frozen preceding context:", spanContext.before, "Target passage:", spanContext.target, "Frozen following context:", spanContext.after, "Output only the replacement passage."] : []),
    ...(sectionContext ? ["Frozen preceding context:", sectionContext.before, "Current document:", current, "Frozen following context:", sectionContext.after, "Output only the replacement section."] : []),
    ...(guides.surface ? [`## Document type (${params.docConfig.surface})\n${guides.surface}`] : []),
    ...(guides.writer ? [`## Writing guidance\n${guides.writer}`] : []),
    ...(taste ? [`## Style and voice\n${taste}`] : []),
    ...(product ? [`## Product context\n${product}`] : []),
    `## Editorial direction\n${params.direction.trim()}`,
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
          ? `Editorial fork attempted tool call(s) (${toolCalls.join(", ")}) instead of outputting Markdown.`
          : `Editorial fork stopped with stopReason="${response.stopReason}".`);
      throw new Error(detail);
    }
    text = response.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
  } else {
    const response = await params.complete([...params.messages, { role: "user", content }]);
    if (response.stopReason !== "stop" || response.toolCalls.length) {
      const detail = response.toolCalls.length > 0
        ? `Editorial fork attempted tool call(s) (${response.toolCalls.map((t) => t.name).join(", ")}) instead of outputting Markdown.`
        : `Editorial fork stopped with stopReason="${response.stopReason}".`;
      throw new Error(detail);
    }
    text = response.text;
  }
  const draft = parseWriterOutput(text);
  if (draft.status === "ok" && !draft.markdown) throw new Error("The Editorial fork returned an empty draft.");
  return draft;
}

export function assembleForkDraft(before: string, markdown: string, targetSection?: string, targetSpan?: string, targetBlock?: string): string {
  return targetBlock ? spliceBlock(before, targetBlock, markdown) : targetSpan ? spliceSpan(before, targetSpan, markdown) : targetSection ? spliceSection(before, targetSection, markdown) : `${markdown}\n`;
}
