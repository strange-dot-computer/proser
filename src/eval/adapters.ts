import path from "node:path";
import { classifyDraftSlop, runEditorialCritic, runPairwiseReviewer, SLOP_CRITERIA } from "../roles/critic.js";
import { assembleForkDraft, draftsCollapsed, routeDraftStrategy, runForkDrafter } from "../roles/fork-drafter.js";
import type { DraftClassifier } from "../roles/fork-drafter.js";
import { filterShadowRubricForReviewer, observeUserCritique } from "../roles/taste-observer.js";
import { parseWriterOutput, runZeroContextWriter } from "../roles/writer.js";
import { analyzeProse, runStaticScan } from "../scanner/static-scanner.js";
import type { LlmClient, LlmMessage, RoleName } from "../types.js";
import { resolveRoleConfig } from "../workspace/config.js";
import { writeFileAtomic } from "../workspace/fs.js";
import { appendSessionMessages, getWriterSessionName, loadSessionMessages } from "../workspace/session.js";
import { saveShadowRubric } from "../workspace/shadow-rubric.js";
import type { PiGuardContextLike } from "../pi/intent-guard.js";
import type { EvalExecutionContext, EvalVariantExecutor } from "./runner.js";
import { EVAL_VARIANTS } from "./types.js";
import type { EvalDraft, EvalFixture, EvalTrack, EvalVariantId } from "./types.js";

export const DEFAULT_EVAL_VARIANTS = EVAL_VARIANTS.slice(0, 3);

export interface EvalRuntime {
  cacheKey: string;
  classify?: DraftClassifier;
  tasteContext?: PiGuardContextLike;
}

const isShadowVariant = (variant: EvalVariantId) =>
  variant === "v4_shadow_rubric" || variant === "v4_shadow_in_writer";

export function builtinEvalRoles(variant: EvalVariantId, track?: EvalTrack | "both"): RoleName[] {
  switch (variant) {
    case "v0_raw_model":
    case "v1_v02_writer":
      return ["writer"];
    case "v2_compressed_reviewer":
      return ["writer", "critic"];
    case "v3_fork_fresh_pairwise":
      return ["writer", "planner", "critic"];
    default:
      return track === "A" ? ["writer", "planner", "critic"] : ["writer", "planner", "critic", "tasteObserver"];
  }
}

export function evalBrief(fixture: EvalFixture) {
  return JSON.stringify({
    audience: fixture.audience, goal: fixture.goal, facts: fixture.facts,
    lockedInvariants: fixture.trackA.lockedInvariants,
  });
}

export async function scanEvalDraft(root: string, markdown: string, fixture: EvalFixture) {
  const checks = fixture.deterministicChecks;
  await writeFileAtomic(path.join(root, "draft.md"), markdown);
  const scan = await runStaticScan(root, "draft.md", checks);
  const telemetry = scan.proseTelemetry!;
  const failedChecks: string[] = [];
  if (checks.minWords !== undefined && telemetry.wordCount < checks.minWords) failedChecks.push("minWords");
  if (checks.maxWords !== undefined && telemetry.wordCount > checks.maxWords) failedChecks.push("maxWords");
  if (checks.maxParagraphWords !== undefined && telemetry.maxParagraphWords > checks.maxParagraphWords) {
    failedChecks.push("maxParagraphWords");
  }
  for (const issue of scan.lintIssues) {
    if (issue.kind === "em-dash" && checks.forbidEmDash) failedChecks.push("forbidEmDash");
    if (issue.kind === "banned-pattern") failedChecks.push(`bannedPatterns: ${issue.detail}`);
  }
  const normalized = markdown.toLowerCase();
  for (const fact of checks.requiredFacts ?? []) {
    if (!normalized.includes(fact.toLowerCase())) failedChecks.push(`requiredFacts: ${fact}`);
  }
  for (const claim of checks.forbiddenClaims ?? []) {
    if (normalized.includes(claim.toLowerCase())) failedChecks.push(`forbiddenClaims: ${claim}`);
  }
  return { telemetry, failedChecks: [...new Set(failedChecks)] };
}

function requireFinished(llm: LlmClient): LlmClient {
  return {
    async complete(request) {
      const response = await llm.complete(request);
      const allowedToolNames = new Set((request.tools ?? []).map((tool) => tool.name));
      const finishedWithAllowedTool =
        response.stopReason === "toolUse" &&
        response.toolCalls.length > 0 &&
        response.toolCalls.every((tc) => allowedToolNames.has(tc.name));
      if (!finishedWithAllowedTool && (response.stopReason !== "stop" || response.toolCalls.length)) {
        throw new Error(`Eval ${request.role} did not finish its response (stopReason=${response.stopReason}, toolCalls=${response.toolCalls.length}).`);
      }
      return response;
    },
  };
}

export function builtinEvalExecutor(variant: EvalVariantId): EvalVariantExecutor {
  return {
    cacheKey: variant,
    async execute(context) {
      if (variant === "v3_fork_fresh_pairwise" || isShadowVariant(variant)) return runPairwiseVariant(variant, context);
      const { fixture, track, previousDraft, previousResult, critiques, scratchDir, config, llm } = context;
      const model = resolveRoleConfig(config, "writer");
      const steerPrompt = track === "A" ? fixture.trackA.prompt : critiques.at(-1)!.userCritiqueVerbatim;
      const background = evalBrief(fixture);
      const docConfig = { target: "draft.md", plan: "plan.md", surface: fixture.surface };
      const safeConfig = { ...config, writer: { allowResearchTools: false, includeFullPeerDocs: false } };
      if (variant === "v0_raw_model") {
        const response = await llm.complete({
          ...model, role: "writer", systemPrompt: "Write the requested document in Markdown.",
          messages: [{ role: "user", content: JSON.stringify({ background, steerPrompt, previousDraft }) }],
          tools: [],
        });
        const output = parseWriterOutput(response.text);
        if (response.stopReason !== "stop" || output.status !== "ok") throw new Error("Raw model did not finish a draft.");
        return { markdown: output.markdown, generatorModels: [model] };
      }
      await writeFileAtomic(path.join(scratchDir, "plan.md"), background);
      if (previousDraft !== undefined) await writeFileAtomic(path.join(scratchDir, "draft.md"), previousDraft);
      const compressed = variant === "v2_compressed_reviewer";
      const writerParams = {
        repoRoot: scratchDir, docSlug: "eval", docConfig, config: safeConfig,
        llm: requireFinished(llm),
      };
      const sessionName = getWriterSessionName(writerParams.docSlug);
      const priorSession = compressed ? undefined : previousResult?.writerSession;
      if (priorSession?.length) await appendSessionMessages(scratchDir, sessionName, priorSession, null);
      const peerDocs = [];
      for (const peer of fixture.peerDocs) {
        if (compressed && Buffer.byteLength(JSON.stringify([...peerDocs, peer])) > 1024) break;
        peerDocs.push(peer);
      }
      const draft = await runZeroContextWriter({
        ...writerParams, steerPrompt, lifecycle: priorSession?.length ? "continue" : "fresh_doc",
        background: !priorSession?.length && peerDocs.length ? JSON.stringify(peerDocs) : undefined,
      });
      if (draft.status !== "ok") throw new Error("Eval Writer requested additional information.");
      if (!compressed) {
        const { messages } = await loadSessionMessages(scratchDir, sessionName);
        return { markdown: draft.after, generatorModels: [model], writerSession: messages };
      }
      const reviewer = resolveRoleConfig(config, "critic");
      const { telemetry } = await scanEvalDraft(scratchDir, draft.after, fixture);
      const critique = await runEditorialCritic({
        repoRoot: scratchDir, docConfig, config: safeConfig, llm: writerParams.llm,
        draft: draft.after, plan: background, telemetry,
      });
      if (critique.status === "pass") return { markdown: draft.after, generatorModels: [model], converged: true };
      const repair = await runZeroContextWriter({
        ...writerParams,
        steerPrompt: [steerPrompt, ...critique.findings.slice(0, 2).map(({ quote, suggestion }) => `${quote}\n${suggestion}`)].join("\n\n"),
      });
      if (repair.status !== "ok") throw new Error("Eval Writer repair requested additional information.");
      return { markdown: repair.after, generatorModels: [model, reviewer] };
    },
  };
}

const FIXTURE_SLOP_ALIASES: Readonly<Record<string, string>> = {
  "essay-vs-docs-register": "essay_preamble",
  "staccato-overcorrection": "ste_staccato",
  "cold-open-jargon": "jargon_before_payoff",
};

function supportedSlopTags(tags: readonly string[]): string[] {
  return tags.map((tag) => FIXTURE_SLOP_ALIASES[tag] ?? tag.replaceAll("-", "_"))
    .filter((tag) => Object.hasOwn(SLOP_CRITERIA, tag));
}

async function runPairwiseVariant(variant: EvalVariantId, context: EvalExecutionContext): Promise<EvalDraft> {
  const { fixture, track, turn, depth, previousDraft, previousResult, critiques, scratchDir, runtime } = context;
  const config = { ...context.config, writer: { allowResearchTools: false, includeFullPeerDocs: false } };
  const llm = requireFinished(context.llm);
  const classify = runtime?.classify;
  const docConfig = { target: "draft.md", plan: "plan.md", surface: fixture.surface };
  const brief = evalBrief(fixture);
  await writeFileAtomic(path.join(scratchDir, docConfig.plan), brief);
  if (previousDraft !== undefined) await writeFileAtomic(path.join(scratchDir, docConfig.target), previousDraft);

  const critique = track === "B" ? critiques.at(-1)! : undefined;
  const steerPrompt = critique?.userCritiqueVerbatim ?? fixture.trackA.prompt;
  const generatorModels = builtinEvalRoles(variant, track).map((role) => resolveRoleConfig(config, role));
  let shadowRubric = previousResult?.shadowRubric;
  if (isShadowVariant(variant) && critique) {
    if (shadowRubric?.length) await saveShadowRubric(scratchDir, shadowRubric);
    const observation = await observeUserCritique({
      repoRoot: scratchDir, config, llm, userMessage: steerPrompt, priorDraftExcerpt: previousDraft,
      surface: fixture.surface, docPath: docConfig.target, ctx: runtime?.tasteContext,
      updatedAt: new Date(turn * 1000).toISOString(),
    });
    shadowRubric = observation.entries;
  }

  const forkModel = resolveRoleConfig(config, "planner");
  const peerDocs = fixture.peerDocs.length ? JSON.stringify(fixture.peerDocs) : undefined;
  const prefix: LlmMessage[] = previousResult?.forkSession ?? [{
    role: "user",
    content: JSON.stringify({
      brief, prompt: fixture.trackA.prompt, peerDocs, seed: previousDraft,
    }),
  }];
  let forkSession = prefix;
  let cacheUsage: { cacheRead?: number; cacheWrite?: number } = {};
  const fork = await runForkDrafter({
    repoRoot: scratchDir, config, docConfig, messages: prefix,
    direction: JSON.stringify({ steerPrompt, currentDraft: previousDraft }),
    async complete(messages: LlmMessage[]) {
      const response = await llm.complete({
        ...forkModel, role: "planner",
        systemPrompt: "You are the editorial Curator. Draft for the audience, goal, and facts in the brief.",
        sessionId: context.forkSessionId,
        messages, tools: [],
      });
      forkSession = [...messages, { role: "assistant", content: response.text }];
      cacheUsage = { cacheRead: response.usage?.cacheRead, cacheWrite: response.usage?.cacheWrite };
      return response;
    },
  });
  if (fork.status !== "ok") throw new Error("Eval Fork requested additional information.");
  const fresh = await runZeroContextWriter({
    repoRoot: scratchDir, docSlug: "eval", docConfig, config, llm,
    steerPrompt, lifecycle: "fresh_doc", background: peerDocs,
    shadowRubricInWriter: variant === "v4_shadow_in_writer",
  });
  if (fresh.status !== "ok") throw new Error("Eval Fresh Writer requested additional information.");
  const forkDraft = assembleForkDraft(previousDraft ?? "", fork.markdown);
  const collapsed = await draftsCollapsed(forkDraft, fresh.after, classify);
  const forkTriage = await classifyDraftSlop(forkDraft, classify);
  const freshTriage = await classifyDraftSlop(fresh.after, classify);
  const routedStrategy = classify ? await routeDraftStrategy({
    lifecycle: critique ? "continue" : "fresh_doc", surface: fixture.surface,
    latestUserTurn: steerPrompt, writerTurnCount: critiques.length - (critique ? 1 : 0),
    consecutiveTonalRevisions: 0,
  }, classify) : undefined;
  const rubric = shadowRubric?.length ? await filterShadowRubricForReviewer({
    entries: shadowRubric, config, surface: fixture.surface, opening: previousDraft,
    ctx: runtime?.tasteContext,
  }) : undefined;
  const review = await runPairwiseReviewer({
    repoRoot: scratchDir, docConfig, config, llm, plan: brief,
    draftA: forkDraft, draftB: fresh.after,
    slopTriageA: forkTriage, slopTriageB: freshTriage,
    telemetryA: analyzeProse(forkDraft, fixture.deterministicChecks),
    telemetryB: analyzeProse(fresh.after, fixture.deterministicChecks),
    shadowRubric: rubric?.rendered,
  });
  const sourceTriage = critique && previousDraft ? await classifyDraftSlop(previousDraft, classify) : undefined;
  return {
    markdown: review.winner === "A" ? forkDraft : fresh.after,
    generatorModels, forkSession, shadowRubric, routedStrategy,
    forkFresh: { fork: forkDraft, fresh: fresh.after, depth, collapsed, ...cacheUsage },
    ...(sourceTriage && critique ? { triage: {
      predictedTags: Object.entries(sourceTriage.scores).filter(([, score]) => score >= 0.25).map(([tag]) => tag),
      actualTags: supportedSlopTags(critique.targetFailureTags),
    } } : {}),
  };
}
