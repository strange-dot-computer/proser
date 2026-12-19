import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  extractSectionContext,
  extractSpanContext, extractBlockContext, spliceBlock,
  spliceSpan,
  extractPlanInvariants,
  extractMechanicalAnchors,
  isLeadSection,
  markdownBodyLines,
  parseMarkdownSections,
  readFrontmatterField,
  spliceSection,
} from "../markdown/sections.js";
import type {
  DocConfig,
  LlmClient,
  LlmMessage,
  LlmToolDefinition,
  PeerDocManifest,
  ProserConfig,
  WriterGap,
  WriterLifecycleMode,
} from "../types.js";
import { resolveDocEntry, resolveLayeredGuides, resolveRoleConfig } from "../workspace/config.js";
import { ensureProserStateDir, getProserStateDir, readTextIfExists, sha256, writeFileAtomic } from "../workspace/fs.js";
import {
  appendSessionMessages,
  getWriterSessionName,
  loadSessionMessages,
  resetSession,
} from "../workspace/session.js";
import {
  getWriterSnapshotPath,
  loadShadowRubric,
  selectActiveShadowChecks,
} from "../workspace/shadow-rubric.js";
import { loadState, saveState } from "../workspace/state.js";
import { runInvestigator, type CommandExecutor } from "./investigator.js";
import { buildWriterPrompt, extractJsonBlock } from "./prompts.js";
import { findTerminalToolCall, SUBMIT_DRAFT_OPTIONS_TOOL } from "./structured-output.js";

const MAX_WRITER_TOOL_STEPS = 16;
const MAX_WRITER_INVESTIGATIONS = 3;
const PEER_SUMMARY_LIMIT = 180;
const sentenceSegmenter = new Intl.Segmenter("en", { granularity: "sentence" });

const WRITER_RESEARCH_TOOLS: LlmToolDefinition[] = [
  {
    name: "read_doc",
    description:
      "Read any markdown documentation file in the repository in full (for example, a neighboring guide or README listed in Related documents).",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Repo-relative path to a markdown file (e.g. docs/quickstart.md).",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "exploration_agent",
    description:
      "Run a read-only exploration agent to inspect the repository or verify related details missing from your brief (up to 3 calls per pass). Returns grounded Markdown findings.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Exploration brief or related codebase questions to investigate." },
        doc: { type: "string", description: "Optional doc slug or repo-relative path to associate with the findings." },
      },
      required: ["prompt"],
    },
  },
];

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
      lifecycle: WriterLifecycleMode;
      turnCount: number;
      before: string;
      after: string;
      gaps: WriterGap[];
    }
  | {
      status: "ok";
      lifecycle: WriterLifecycleMode;
      turnCount: number;
      before: string;
      after: string;
      gaps: WriterGap[];
      passage?: string;
      publish?: () => Promise<void>;
    };

export async function isShadowRubricPath(
  repoRoot: string,
  candidate: string,
  includeDirectory = false,
): Promise<boolean> {
  const dir = path.resolve(getProserStateDir(repoRoot));
  const matches = (file: string, root: string) =>
    (includeDirectory && file === root) ||
    file === path.join(root, "shadow-rubric.json") ||
    file === path.join(root, "shadow-rubric.md");
  if (matches(candidate, dir)) return true;
  try {
    const [file, resolvedDir] = await Promise.all([realpath(candidate), realpath(dir)]);
    return matches(file, resolvedDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function loadPeerDocs(
  repoRoot: string,
  paths: string[],
): Promise<Array<{ path: string; content: string }>> {
  const resolvedRoot = path.resolve(repoRoot);
  const seen = new Set<string>();
  const out: Array<{ path: string; content: string }> = [];

  for (const rawPath of paths) {
    const clean = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    const resolved = path.resolve(resolvedRoot, clean);
    if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
      continue;
    }
    if (await isShadowRubricPath(repoRoot, resolved)) continue;
    const content = await readTextIfExists(resolved);
    if (content !== null && content.trim().length > 0) {
      out.push({ path: clean, content: content.trim() });
    }
  }
  return out;
}

export async function buildPeerDocManifests(
  repoRoot: string,
  paths: string[],
): Promise<PeerDocManifest[]> {
  const docs = await loadPeerDocs(repoRoot, paths);
  return docs.map(({ path: peerPath, content }) => {
    const { frontmatter, sections } = parseMarkdownSections(content);
    const route = readFrontmatterField(frontmatter, "route")?.value;
    let title = readFrontmatterField(frontmatter, "title")?.value;
    let summary = readFrontmatterField(frontmatter, "description")?.value;
    const opening: string[] = [];

    for (const { text, fenced } of markdownBodyLines(content)) {
      const heading = /^ {0,3}#{1,6}[ \t]+(.+?)\s*#*\s*$/.exec(text);
      if (!fenced && heading && /^ {0,3}#[ \t]/.test(text)) title ??= heading[1];
      if (fenced || heading || !text.trim()) {
        if (opening.length > 0) break;
        continue;
      }
      opening.push(text.trim());
    }
    summary ??= sentenceSegmenter.segment(opening.join(" "))[Symbol.iterator]().next().value?.segment.trim() ?? "";
    return {
      path: peerPath,
      ...(route ? { route } : {}),
      title: title ?? path.basename(peerPath, path.extname(peerPath)),
      headings: sections.map(({ heading }) => heading),
      summary: summary.replace(/\s+/g, " ").slice(0, PEER_SUMMARY_LIMIT),
    };
  });
}

export async function runZeroContextWriter(params: {
  repoRoot: string;
  docSlug: string;
  docConfig: DocConfig;
  config: ProserConfig;
  mode?: "full" | "section";
  lifecycle?: WriterLifecycleMode;
  anchored?: boolean;
  targetSection?: string;
  targetSpan?: string;
  targetBlock?: string;
  steerPrompt?: string;
  background?: string;
  peerDocs?: string[];
  tonalCorrection?: boolean;
  dryRun?: boolean;
  draftBase?: string;
  shadowRubricInWriter?: boolean;
  allowResearchTools?: boolean;
  exec?: CommandExecutor;
  llm: LlmClient;
}): Promise<WriterRunResult> {
  const roleCfg = resolveRoleConfig(params.config, "writer");
  const planRelPath = params.docConfig.plan;
  const planPath = planRelPath ? path.resolve(params.repoRoot, planRelPath) : null;
  const targetPath = path.resolve(params.repoRoot, params.docConfig.target);

  const guideConfig = params.config.guides;
  const explicitGuides = [
    guideConfig?.taste,
    guideConfig?.product,
    guideConfig?.writer,
    guideConfig?.surfaces?.[params.docConfig.surface],
  ].flatMap((value) => value ?? []).map((file) => file.startsWith("~/")
    ? path.join(os.homedir(), file.slice(2))
    : path.resolve(params.repoRoot, file));
  const inputPaths = [targetPath, planPath, ...explicitGuides];
  const restrictedInputs = await Promise.all(inputPaths.map((file) =>
    file ? isShadowRubricPath(params.repoRoot, file) : false,
  ));
  if (restrictedInputs.some(Boolean)) {
    throw new Error("The shadow rubric cannot be configured as a Writer input file.");
  }

  const [planContent, existingDocRaw, guides] = await Promise.all([
    planPath ? readTextIfExists(planPath) : Promise.resolve(null),
    readTextIfExists(targetPath),
    resolveLayeredGuides(params.repoRoot, params.config, params.docConfig.surface),
  ]);

  const before = existingDocRaw ?? "";
  const existingDoc = params.draftBase ?? before;
  const originalBlock = params.targetBlock ? extractBlockContext(before, params.targetBlock) : undefined;
  const prevEntry = (await loadState(params.repoRoot)).docs[params.docSlug];
  const sessionName = getWriterSessionName(params.docSlug);
  const writerSessionName = params.shadowRubricInWriter ? `${sessionName}.eval-shadow` : sessionName;
  const priorSession = await loadSessionMessages(params.repoRoot, writerSessionName);

  // Resolve effective lifecycle: normalize legacy mode -> lifecycle, and upgrade `continue` when no prior session exists.
  let requestedLifecycle: WriterLifecycleMode =
    params.lifecycle ?? (params.mode === "section" ? "fresh_section" : "fresh_doc");

  if (requestedLifecycle === "fresh_section" && (!params.targetSection || existingDoc.trim().length === 0)) {
    requestedLifecycle = "fresh_doc";
  }

  let effectiveLifecycle: WriterLifecycleMode = requestedLifecycle;
  if (effectiveLifecycle === "continue" && (priorSession.messages.length === 0 ||
      (prevEntry?.lastCompiledHash !== undefined && prevEntry.lastCompiledHash !== sha256(before)))) {
    effectiveLifecycle = "fresh_doc";
  }

  const allowResearchTools =
    params.allowResearchTools ?? Boolean(params.config.writer?.allowResearchTools);
  const tools = allowResearchTools ? WRITER_RESEARCH_TOOLS : [];

  const anchored = params.anchored ?? true;
  let allMessages: LlmMessage[];
  let newTurnMessages: LlmMessage[];
  let parentId: string | null = null;

  if (effectiveLifecycle === "continue") {
    const followUpParts: string[] = [];
    if (params.steerPrompt?.trim()) {
      followUpParts.push("## Follow-up direction", params.steerPrompt.trim());
    }
    if (params.background?.trim()) {
      followUpParts.push("## Additional verified facts", params.background.trim());
    }
    if (planContent?.trim()) {
      followUpParts.push("## Updated editorial brief", planContent.trim());
    }
    if (followUpParts.length === 0) {
      followUpParts.push("Refine the document cleanly according to the current brief.");
    }
    const followUpMsg: LlmMessage = {
      role: "user",
      content: followUpParts.join("\n\n"),
      timestamp: Date.now(),
    };
    parentId = priorSession.leafId;
    newTurnMessages = [followUpMsg];
    allMessages = [...priorSession.messages, followUpMsg];
  } else {
    // Rotate to a fresh Writer session.
    const userParts: string[] = [];
    if (planContent?.trim()) {
      userParts.push("## Editorial brief", planContent.trim());
    }
    if (params.steerPrompt?.trim()) {
      userParts.push("## Direction for this pass", params.steerPrompt.trim());
    }
    if (params.background?.trim()) {
      userParts.push("## Verified facts", params.background.trim());
    }
    const peerDocPaths = [...(params.docConfig.peerDocs ?? []), ...(params.peerDocs ?? [])];
    if (params.config.writer?.includeFullPeerDocs) {
      const peerDocs = await loadPeerDocs(params.repoRoot, peerDocPaths);
      if (peerDocs.length) {
        userParts.push(
          "## Related documents (read-only)",
          peerDocs.map((doc) => `--- ${doc.path} ---\n${doc.content}`).join("\n\n"),
        );
      }
    } else {
      const manifests = await buildPeerDocManifests(params.repoRoot, peerDocPaths);
      if (manifests.length) {
        userParts.push("## Related documents", JSON.stringify(manifests));
      }
    }

    if (params.targetBlock || params.targetSpan) {
      const ctx = originalBlock ? { ...originalBlock, target: existingDoc.slice(originalBlock.before.length, existingDoc.length - originalBlock.after.length) } : extractSpanContext(existingDoc, params.targetSpan!);
      userParts.push("## Frozen preceding context", ctx.before, "## Target passage", ctx.target, "## Frozen following context", ctx.after, "Output only the replacement passage.");
    } else if (effectiveLifecycle === "fresh_section" && params.targetSection) {
      const ctx = extractSectionContext(existingDoc, params.targetSection);
      userParts.push(isLeadSection(ctx.targetHeading)
        ? "## Section to write\nOpening paragraphs"
        : `## Section to write\n${ctx.headingLine ?? `## ${ctx.targetHeading}`}`);
      if (params.draftBase !== undefined) {
        userParts.push("## Current draft to repair", existingDoc);
      }
      if (ctx.before) {
        userParts.push("## Preceding sections (read-only)", ctx.before);
      }
      if (ctx.after) {
        userParts.push("## Following sections (read-only)", ctx.after);
      }
    } else if (anchored && existingDoc.trim().length > 0) {
      userParts.push(
        "## Current document (preserve strong phrasing and anchors unless directed)",
        existingDoc.trim(),
      );
    }

    if (userParts.length === 0) {
      userParts.push("Draft the document concisely based on the surface guide.");
    }

    const firstMsg: LlmMessage = {
      role: "user",
      content: userParts.join("\n\n"),
      timestamp: Date.now(),
    };
    newTurnMessages = [firstMsg];
    allMessages = [firstMsg];
  }

  let systemPrompt = buildWriterPrompt(params.docConfig.surface, effectiveLifecycle, {
    tasteGuide: guides.taste,
    writerGuide: guides.writer,
    surfaceGuide: guides.surface,
    allowResearchTools,
    targetSection: params.targetSection,
    targetSpan: params.targetBlock ?? params.targetSpan,
  });

  if (guides.product) systemPrompt += `\n\n## Product context\n${guides.product}`;

  if (params.shadowRubricInWriter) {
    const entries = selectActiveShadowChecks(await loadShadowRubric(params.repoRoot));
    if (entries.length > 0) {
      systemPrompt += "\n\n## Style targets\n" +
        entries.map((entry) => `- ${entry.rule}`).join("\n");
    }
  }

  let finalText = "";
  const maxSteps = allowResearchTools ? MAX_WRITER_TOOL_STEPS : 1;
  let investigationCount = 0;

  for (let step = 0; step < maxSteps; step++) {
    const response = await params.llm.complete({
      role: "writer",
      provider: roleCfg.provider,
      model: roleCfg.model,
      reasoning: roleCfg.reasoning,
      systemPrompt,
      messages: allMessages,
      tools,
    });

    if (!allowResearchTools || response.toolCalls.length === 0) {
      finalText = response.text;
      const assistantMsg: LlmMessage = {
        role: "assistant",
        content: response.text,
        timestamp: Date.now(),
      };
      newTurnMessages.push(assistantMsg);
      break;
    }

    const assistantMsg: LlmMessage = {
      role: "assistant",
      content: response.text,
      toolCalls: response.toolCalls,
      timestamp: Date.now(),
    };
    allMessages.push(assistantMsg);
    newTurnMessages.push(assistantMsg);

    for (const tc of response.toolCalls) {
      let content: string;
      let isError = false;
      try {
        if (tc.name === "read_doc") {
          const rawPath = String(tc.arguments.path ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
          if (!rawPath) throw new Error("read_doc requires a non-empty repo-relative path.");
          const resolvedRoot = path.resolve(params.repoRoot);
          const requestedPath = path.resolve(resolvedRoot, rawPath);
          if (requestedPath !== resolvedRoot && !requestedPath.startsWith(`${resolvedRoot}${path.sep}`)) {
            throw new Error(`Path "${rawPath}" is outside the repository root.`);
          }
          if (!/\.(md|mdx|txt|rst|adoc)$/i.test(requestedPath)) {
            throw new Error(`read_doc only reads documentation files, not "${rawPath}". Use exploration_agent for codebase questions.`);
          }
          if (await isShadowRubricPath(params.repoRoot, requestedPath)) {
            throw new Error("This path is outside Writer context.");
          }
          const docText = await readTextIfExists(requestedPath);
          if (docText === null) throw new Error(`Document not found: ${rawPath}`);
          content = docText;
        } else if (tc.name === "exploration_agent") {
          if (investigationCount >= MAX_WRITER_INVESTIGATIONS) {
            throw new Error(
              `Reached the limit of ${MAX_WRITER_INVESTIGATIONS} exploration_agent calls for this pass. Draft with the facts gathered or report blocking gaps via proser-needs-info.`,
            );
          }
          const question = String(tc.arguments.prompt ?? tc.arguments.question ?? "").trim();
          if (!question) throw new Error("exploration_agent requires a non-empty prompt.");
          const doc = typeof tc.arguments.doc === "string" ? tc.arguments.doc.trim() : "";
          investigationCount++;
          const card = await runInvestigator({
            repoRoot: params.repoRoot,
            docSlug: doc ? resolveDocEntry(params.config, doc).slug : params.docSlug,
            question,
            config: params.config,
            scan: null,
            llm: params.llm,
            exec: params.exec,
          });
          content = card.answer;
        } else {
          throw new Error(`Unknown writer tool: ${tc.name}`);
        }
      } catch (err: unknown) {
        isError = true;
        content = `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
      const toolMsg: LlmMessage = {
        role: "toolResult",
        toolCallId: tc.id,
        toolName: tc.name,
        content,
        isError,
        timestamp: Date.now(),
      };
      allMessages.push(toolMsg);
      newTurnMessages.push(toolMsg);
    }
  }

  const parsed = parseWriterOutput(finalText);
  if (params.dryRun && parsed.status === "ok" && !parsed.markdown) {
    throw new Error("The Writer returned an empty draft.");
  }
  if (parsed.status === "needs_info") {
    return {
      status: "needs_info",
      lifecycle: effectiveLifecycle,
      turnCount: prevEntry?.writerTurnCount ?? 0,
      before,
      after: before,
      gaps: parsed.gaps,
    };
  }

  const finalDoc =
    params.targetBlock ? spliceBlock(before, params.targetBlock, parsed.markdown) : params.targetSpan ? spliceSpan(existingDoc, params.targetSpan, parsed.markdown) : effectiveLifecycle === "fresh_section" && params.targetSection
      ? spliceSection(existingDoc, params.targetSection, parsed.markdown)
      : `${parsed.markdown}\n`;

  const nextTurnCount =
    effectiveLifecycle === "continue" ? (prevEntry?.writerTurnCount ?? 0) + 1 : 1;
  const nextConsecutiveTonal = params.tonalCorrection
    ? (params.dryRun || effectiveLifecycle === "continue" ? prevEntry?.consecutiveTonalRevisions ?? 0 : 0) + 1
    : 0;

  const publish = async () => {
    if ((await readTextIfExists(targetPath) ?? "") !== before) {
      throw new Error(`Document changed while drafting: ${targetPath}`);
    }
    if (effectiveLifecycle !== "continue") {
      await resetSession(params.repoRoot, writerSessionName);
    }
    const { sessionId } = await appendSessionMessages(
      params.repoRoot, writerSessionName, newTurnMessages, parentId,
    );
    await publishWriterDraft({
      repoRoot: params.repoRoot,
      docSlug: params.docSlug,
      docConfig: params.docConfig,
      markdown: finalDoc,
      sessionId,
      turnCount: nextTurnCount,
      consecutiveTonalRevisions: nextConsecutiveTonal,
      planContent,
    });
  };

  if (!params.dryRun) await publish();

  return {
    status: "ok",
    lifecycle: effectiveLifecycle,
    turnCount: nextTurnCount,
    before,
    after: finalDoc,
    gaps: parsed.gaps,
    ...(params.dryRun ? { publish, passage: parsed.markdown } : {}),
  };
}

export interface IndependentDraftOption {
  angle: string;
  markdown: string;
  after: string;
  passage: string;
}

export interface IndependentDraftRunResult {
  status: "ok" | "needs_info";
  before: string;
  options: IndependentDraftOption[];
  gaps: WriterGap[];
}

export async function runIndependentDraft(params: {
  repoRoot: string;
  docSlug: string;
  docConfig: DocConfig;
  config: ProserConfig;
  llm: LlmClient;
  blindToCurrentDoc: boolean;
  targetSection?: string;
  targetSpan?: string;
  targetBlock?: string;
  adversarial?: boolean;
  direction?: string;
  background?: string;
  peerDocs?: string[];
  allowResearchTools?: boolean;
  exec?: CommandExecutor;
}): Promise<IndependentDraftRunResult> {
  const roleCfg = resolveRoleConfig(params.config, "writer");
  const targetPath = path.resolve(params.repoRoot, params.docConfig.target);
  const planPath = params.docConfig.plan
    ? path.resolve(params.repoRoot, params.docConfig.plan)
    : null;

  const [planContent, existingDocRaw, guides] = await Promise.all([
    planPath ? readTextIfExists(planPath) : Promise.resolve(null),
    readTextIfExists(targetPath),
    resolveLayeredGuides(params.repoRoot, params.config, params.docConfig.surface),
  ]);

  const before = existingDocRaw ?? "";
  const isSection = Boolean(params.targetSection && before.trim().length > 0);
  const effectiveLifecycle: WriterLifecycleMode = isSection ? "fresh_section" : "fresh_doc";
  const allowResearchTools =
    params.allowResearchTools ?? Boolean(params.config.writer?.allowResearchTools);
  const tools = [
    ...(allowResearchTools ? WRITER_RESEARCH_TOOLS : []),
    SUBMIT_DRAFT_OPTIONS_TOOL,
  ];
  const optionCount = 1;

  const userParts: string[] = [];
  const brief = params.blindToCurrentDoc || params.adversarial ? extractPlanInvariants(planContent) : planContent;
  if (brief?.trim()) userParts.push("## Editorial brief", brief);
  if (params.adversarial) userParts.push("## Incumbent framing to pressure-test (not mandatory instructions)", planContent ?? "", "Preserve locked facts, API names, prerequisites and mechanical anchors. Challenge additive patch-rot, buried leads, conceptual leaps and taste drift.");
  if (params.direction?.trim()) {
    userParts.push(params.adversarial ? "Incumbent direction to challenge" : "## Direction for this pass", params.direction.trim());
  }
  if (params.background?.trim()) {
    userParts.push("## Verified facts", params.background.trim());
  }

  const peerDocPaths = [...(params.docConfig.peerDocs ?? []), ...(params.peerDocs ?? [])];
  if (params.config.writer?.includeFullPeerDocs) {
    const peerDocs = await loadPeerDocs(params.repoRoot, peerDocPaths);
    if (peerDocs.length) {
      userParts.push(
        "## Related documents (read-only)",
        peerDocs.map((doc) => `--- ${doc.path} ---\n${doc.content}`).join("\n\n"),
      );
    }
  } else {
    const manifests = await buildPeerDocManifests(params.repoRoot, peerDocPaths);
    if (manifests.length) {
      userParts.push("## Related documents", JSON.stringify(manifests));
    }
  }

  if (params.targetBlock || params.targetSpan) {
    const ctx = params.targetBlock ? extractBlockContext(before, params.targetBlock) : extractSpanContext(before, params.targetSpan!);
    userParts.push("## Frozen preceding context", ctx.before, "## Frozen following context", ctx.after, "## Target passage", params.blindToCurrentDoc ? "Draft a fresh replacement passage." : ctx.target, "Output only the replacement passage.");
  } else if (isSection && params.targetSection) {
    const ctx = extractSectionContext(before, params.targetSection);
    userParts.push(
      isLeadSection(ctx.targetHeading)
        ? "## Section to write\nOpening paragraphs"
        : `## Section to write\n${ctx.headingLine ?? `## ${ctx.targetHeading}`}`,
    );
    if (!params.blindToCurrentDoc && before.trim().length > 0) {
      userParts.push("## Current document (for reference; reshape the target section freely)", before.trim());
    }
    if (ctx.before) {
      userParts.push("## Preceding sections (read-only)", ctx.before);
    }
    if (ctx.after) {
      userParts.push("## Following sections (read-only)", ctx.after);
    }
  } else if (params.blindToCurrentDoc) {
    const anchors = extractMechanicalAnchors(before);
    if (anchors.leading || anchors.trailing) {
      userParts.push(
        "## Required mechanical anchors (preserve leading and trailing placement)",
        [anchors.leading, anchors.trailing].filter(Boolean).join("\n\n"),
      );
    }
  } else if (before.trim().length > 0) {
    userParts.push(
      "## Current document (preserve strong facts and anchors while offering distinct angles)",
      before.trim(),
    );
  }

  userParts.push(
    [
      `## Task\nProduce one independent draft option via \`${SUBMIT_DRAFT_OPTIONS_TOOL.name}\`. Choose a concrete opening hook, structural ordering, or framing angle. Give each option a 1-sentence \`angle\` label and complete Markdown.`,
    ].join("\n\n"),
  );

  const systemPrompt = `${buildWriterPrompt(params.docConfig.surface, effectiveLifecycle, {
    tasteGuide: guides.taste,
    writerGuide: guides.writer,
    surfaceGuide: guides.surface,
    allowResearchTools,
    targetSection: params.targetSection,
    targetSpan: params.targetBlock ?? params.targetSpan,
  })}${guides.product ? `\n\n## Product context\n${guides.product}` : ""}

Independent drafting rules:
- Produce one independently drafted option in one \`${SUBMIT_DRAFT_OPTIONS_TOOL.name}\` call.
- Develop the assigned angle independently.
- You may call \`read_doc\` or \`exploration_agent\` first if you need to verify a detail, then finish by calling \`${SUBMIT_DRAFT_OPTIONS_TOOL.name}\`.`;

  const allMessages: LlmMessage[] = [
    {
      role: "user",
      content: userParts.join("\n\n"),
      timestamp: Date.now(),
    },
  ];

  const maxSteps = allowResearchTools ? MAX_WRITER_TOOL_STEPS : 2;
  let investigationCount = 0;
  let rawOptions: Array<{ angle: string; markdown: string }> = [];
  let gaps: WriterGap[] = [];

  for (let step = 0; step < maxSteps; step++) {
    const response = await params.llm.complete({
      role: "writer",
      provider: roleCfg.provider,
      model: roleCfg.model,
      reasoning: roleCfg.reasoning,
      systemPrompt,
      messages: allMessages,
      tools,
    });

    const submitted = findTerminalToolCall(response.toolCalls, SUBMIT_DRAFT_OPTIONS_TOOL.name);
    if (submitted) {
      const args = submitted.arguments as {
        options?: Array<{ angle?: unknown; markdown?: unknown }>;
        gaps?: Array<{ question?: unknown; reason?: unknown }>;
      };
      if (Array.isArray(args.gaps)) {
        gaps = args.gaps
          .filter((g) => g && typeof g.question === "string" && g.question.trim())
          .map((g) => ({
            question: String(g.question).trim(),
            blocking: true,
          }));
      }
      if (Array.isArray(args.options)) {
        rawOptions = args.options
          .map((o, idx) => ({
            angle: typeof o?.angle === "string" && o.angle.trim()
              ? o.angle.trim()
              : `Option ${idx + 1}`,
            markdown: typeof o?.markdown === "string" ? o.markdown.trim() : "",
          }))
          .filter((o) => o.markdown.length > 0);
      }
      break;
    }

    const researchCalls = response.toolCalls.filter(
      (tc) => tc.name === "read_doc" || tc.name === "exploration_agent",
    );
    if (!allowResearchTools || researchCalls.length === 0) {
      // Plain-text / JSON fallback (handles mocks or providers that reply directly without tool call)
      const trimmed = response.text.trim();
      if (trimmed.startsWith("{") || trimmed.includes("```json")) {
        try {
          const parsed = extractJsonBlock<{
            options?: Array<{ angle?: unknown; markdown?: unknown }>;
            gaps?: Array<{ question?: unknown; reason?: unknown }>;
          }>(trimmed);
          if (Array.isArray(parsed.options)) {
            rawOptions = parsed.options
              .map((o, idx) => ({
                angle: typeof o?.angle === "string" && o.angle.trim()
                  ? o.angle.trim()
                  : `Option ${idx + 1}`,
                markdown: typeof o?.markdown === "string" ? o.markdown.trim() : "",
              }))
              .filter((o) => o.markdown.length > 0);
          }
          if (Array.isArray(parsed.gaps)) {
            gaps = parsed.gaps
              .filter((g) => g && typeof g.question === "string" && g.question.trim())
              .map((g) => ({
                question: String(g.question).trim(),
                blocking: true,
              }));
          }
        } catch {
          // Fall through to parseWriterOutput
        }
      }
      if (rawOptions.length === 0 && gaps.length === 0 && trimmed) {
        const single = parseWriterOutput(trimmed);
        if (single.status === "needs_info") {
          gaps = single.gaps;
        } else if (single.markdown) {
          rawOptions = [{ angle: "Direct draft", markdown: single.markdown }];
        }
      }
      break;
    }

    allMessages.push({
      role: "assistant",
      content: response.text,
      toolCalls: response.toolCalls,
      timestamp: Date.now(),
    });

    for (const tc of response.toolCalls) {
      let content: string;
      let isError = false;
      try {
        if (tc.name === "read_doc") {
          const rawPath = String(tc.arguments.path ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
          if (!rawPath) throw new Error("read_doc requires a non-empty repo-relative path.");
          const resolvedRoot = path.resolve(params.repoRoot);
          const requestedPath = path.resolve(resolvedRoot, rawPath);
          if (requestedPath !== resolvedRoot && !requestedPath.startsWith(`${resolvedRoot}${path.sep}`)) {
            throw new Error(`Path "${rawPath}" is outside the repository root.`);
          }
          if (params.blindToCurrentDoc && requestedPath === targetPath) {
            throw new Error("This pass drafts fresh without copying the current target document. Read neighboring docs or use the brief instead.");
          }
          if (!/\.(md|mdx|txt|rst|adoc)$/i.test(requestedPath)) {
            throw new Error(`read_doc only reads documentation files, not "${rawPath}". Use exploration_agent for codebase questions.`);
          }
          if (await isShadowRubricPath(params.repoRoot, requestedPath)) {
            throw new Error("This path is outside Writer context.");
          }
          const docText = await readTextIfExists(requestedPath);
          if (docText === null) throw new Error(`Document not found: ${rawPath}`);
          content = docText;
        } else if (tc.name === "exploration_agent") {
          if (investigationCount >= MAX_WRITER_INVESTIGATIONS) {
            throw new Error(
              `Reached the limit of ${MAX_WRITER_INVESTIGATIONS} exploration_agent calls for this pass. Submit your options via ${SUBMIT_DRAFT_OPTIONS_TOOL.name}.`,
            );
          }
          const question = String(tc.arguments.prompt ?? tc.arguments.question ?? "").trim();
          if (!question) throw new Error("exploration_agent requires a non-empty prompt.");
          const doc = typeof tc.arguments.doc === "string" ? tc.arguments.doc.trim() : "";
          investigationCount++;
          const card = await runInvestigator({
            repoRoot: params.repoRoot,
            docSlug: doc ? resolveDocEntry(params.config, doc).slug : params.docSlug,
            question,
            config: params.config,
            scan: null,
            llm: params.llm,
            exec: params.exec,
          });
          content = card.answer;
        } else {
          throw new Error(`Unknown writer tool: ${tc.name}`);
        }
      } catch (err: unknown) {
        isError = true;
        content = `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
      allMessages.push({
        role: "toolResult",
        toolCallId: tc.id,
        toolName: tc.name,
        content,
        isError,
        timestamp: Date.now(),
      });
    }
  }

  if (rawOptions.length === 0 && gaps.length > 0) {
    return { status: "needs_info", before, options: [], gaps };
  }
  if (rawOptions.length === 0) {
    throw new Error("The independent Writer did not return a draft.");
  }

  const options: IndependentDraftOption[] = rawOptions.slice(0, optionCount).map((opt) => ({
    angle: opt.angle,
    markdown: opt.markdown,
    passage: opt.markdown,
    after:
      params.targetBlock ? spliceBlock(before, params.targetBlock, opt.markdown) : params.targetSpan ? spliceSpan(before, params.targetSpan, opt.markdown) : isSection && params.targetSection
        ? spliceSection(before, params.targetSection, opt.markdown)
        : `${opt.markdown}\n`,
  }));

  if (params.blindToCurrentDoc && !params.targetSpan && !params.targetBlock && !isSection) {
    const anchors = extractMechanicalAnchors(before);
    for (const option of options) {
      if (anchors.leading && !option.after.includes(anchors.leading.trim())) option.after = anchors.leading + option.after;
      if (anchors.trailing && !option.after.includes(anchors.trailing.trim())) option.after = option.after.trimEnd() + "\n\n" + anchors.trailing;
    }
  }
  return { status: "ok", before, options, gaps };
}

export async function publishWriterDraft(params: {
  repoRoot: string;
  docSlug: string;
  docConfig: DocConfig;
  markdown: string;
  sessionId?: string;
  turnCount: number;
  consecutiveTonalRevisions: number;
  planContent?: string | null;
}): Promise<void> {
  const { repoRoot, docSlug, docConfig, markdown } = params;
  if (!params.sessionId) await resetSession(repoRoot, getWriterSessionName(docSlug));
  await writeFileAtomic(path.resolve(repoRoot, docConfig.target), markdown);
  await ensureProserStateDir(repoRoot);
  await writeFileAtomic(getWriterSnapshotPath(repoRoot, docSlug), markdown);
  const state = await loadState(repoRoot);
  state.docs[docSlug] = {
    target: docConfig.target,
    lastCompiledHash: sha256(markdown),
    lastCompiledAt: new Date().toISOString(),
    ...(params.planContent ? { lastPlanHash: sha256(params.planContent) } : {}),
    ...(params.sessionId ? { writerSessionId: params.sessionId } : {}),
    writerTurnCount: params.turnCount,
    consecutiveTonalRevisions: params.consecutiveTonalRevisions,
    lastReviewFlags: state.docs[docSlug]?.lastReviewFlags ?? [],
  };
  await saveState(repoRoot, state);
}
