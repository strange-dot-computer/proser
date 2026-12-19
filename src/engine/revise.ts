import { runLintPipeline } from "../roles/lint-pipeline.js";
import path from "node:path";
import { runBlindColdReader } from "../roles/cold-reader.js";
import { runEditorialCritic } from "../roles/critic.js";
import { runEditorialPlanner } from "../roles/planner.js";
import { runFactualVerifier } from "../roles/verifier.js";
import { runZeroContextWriter } from "../roles/writer.js";
import { runStaticScan } from "../scanner/static-scanner.js";
import type {
  CompileDirective,
  DocStateEntry,
  EditorialCritique,
  InitMode,
  LifecycleOverride,
  LlmClient,
  ModelOverrideOptions,
  ResearchMode,
  ReviseOptions,
  ReviseResult,
  ScanSnapshot,
  VerdictRecord,
  WriterGap,
  WriterLifecycleMode,
} from "../types.js";
import {
  applyModelOverride,
  loadConfig,
  resolveDocEntry,
  resolveResearchMode,
  resolveStaticScanOptions,
} from "../workspace/config.js";
import {
  createSimpleDiff,
  readTextIfExists,
  sha256,
  withDocLock,
} from "../workspace/fs.js";
import {
  loadState,
  loadVerdicts,
  saveScanSnapshot,
  saveState,
  saveVerdicts,
} from "../workspace/state.js";

async function detectManualEdit(
  repoRoot: string,
  docSlug: string,
  targetRelPath: string,
): Promise<{ detected: boolean; currentContent: string | null; stateEntry?: DocStateEntry }> {
  const state = await loadState(repoRoot);
  const entry = state.docs[docSlug];
  const currentContent = await readTextIfExists(path.resolve(repoRoot, targetRelPath));
  if (!entry || currentContent === null) {
    return { detected: false, currentContent, stateEntry: entry };
  }
  const currentHash = sha256(currentContent);
  return {
    detected: currentHash !== entry.lastCompiledHash,
    currentContent,
    stateEntry: entry,
  };
}

async function resolveInitMode(
  repoRoot: string,
  planRelPath: string | undefined,
  targetRelPath: string,
  requested?: InitMode,
): Promise<InitMode | null> {
  if (planRelPath) {
    const existingPlan = await readTextIfExists(path.resolve(repoRoot, planRelPath));
    if (existingPlan !== null && existingPlan.trim().length > 0) {
      return null;
    }
  }
  if (requested) {
    return requested;
  }
  const existingDoc = await readTextIfExists(path.resolve(repoRoot, targetRelPath));
  return existingDoc !== null && existingDoc.trim().length > 0 ? "adopt" : "fresh";
}

function normalizeDirectiveLifecycle(directive: CompileDirective): {
  kind: "write" | "none" | "needs_research";
  lifecycle?: WriterLifecycleMode;
  anchored?: boolean;
} {
  if (directive.mode === "none") {
    return { kind: "none" };
  }
  if (directive.mode === "needs_research") {
    return { kind: "needs_research" };
  }
  if (directive.mode === "continue") {
    return { kind: "write", lifecycle: "continue", anchored: true };
  }
  if (directive.mode === "fresh_section" || directive.mode === "section") {
    return { kind: "write", lifecycle: "fresh_section", anchored: true };
  }
  return {
    kind: "write",
    lifecycle: "fresh_doc",
    anchored: directive.anchored ?? true,
  };
}

function resolveEffectiveWriterDispatch(params: {
  directive: CompileDirective;
  lifecycleOverride?: LifecycleOverride;
  modeOverride?: "full" | "section";
  targetSectionOverride?: string;
  manualEditDetected: boolean;
}): {
  lifecycle: WriterLifecycleMode;
  anchored: boolean;
  targetSection?: string;
} {
  const norm = normalizeDirectiveLifecycle(params.directive);
  let lifecycle: WriterLifecycleMode = norm.lifecycle ?? "fresh_doc";
  let anchored = norm.anchored ?? true;
  const targetSection = params.targetSectionOverride ?? params.directive.targetSection;

  // Apply explicit caller overrides first.
  if (params.lifecycleOverride === "continue") {
    lifecycle = "continue";
    anchored = true;
  } else if (params.lifecycleOverride === "fresh") {
    lifecycle = "fresh_doc";
    anchored = true;
  } else if (params.lifecycleOverride === "clean_slate") {
    lifecycle = "fresh_doc";
    anchored = false;
  } else if (params.lifecycleOverride === "section") {
    lifecycle = "fresh_section";
    anchored = true;
  } else if (params.modeOverride === "section") {
    lifecycle = "fresh_section";
    anchored = true;
  } else if (params.modeOverride === "full") {
    lifecycle = "fresh_doc";
  }

  // Manual-edit safety: retire stale Writer session unless the caller explicitly forced `continue`.
  if (
    params.manualEditDetected &&
    lifecycle === "continue" &&
    params.lifecycleOverride !== "continue"
  ) {
    lifecycle = "fresh_doc";
    anchored = true;
  }

  return { lifecycle, anchored, targetSection };
}

function buildPlannerUserPrompt(params: {
  rawUserFeedback: string;
  verifiedFacts?: string;
  initMode: InitMode | null;
  manualEditDetected: boolean;
  stateEntry?: DocStateEntry;
  maxSessionTurns: number;
  scan: ScanSnapshot;
  lifecycleOverride?: LifecycleOverride;
  modeOverride?: "full" | "section";
  targetSectionOverride?: string;
}): string {
  const parts: string[] = [];

  if (params.initMode === "adopt") {
    parts.push(
      "=== EXISTING DOCUMENT CONTEXT ===",
      "The target document already exists on disk without a plan file yet. Call `read_doc` to inspect its existing structure, proof snippets, and brand/legal anchors so you preserve what works (keeping `anchored: true` unless the user asks for a clean-slate rewrite).",
    );
  } else if (params.initMode === "fresh") {
    parts.push(
      "=== NEW DOCUMENT CONTEXT ===",
      "The target document does not exist yet. Decide the reader, opening beat, and structure before dispatching the Writer.",
    );
  }

  parts.push("=== VERBATIM USER FEEDBACK ===", params.rawUserFeedback);

  if (params.verifiedFacts) {
    parts.push("=== VERIFIED FACTUAL DELTAS FROM HOST ===", params.verifiedFacts);
  }

  const telemetryLines = [
    `writerTurnCount: ${params.stateEntry?.writerTurnCount ?? 0}`,
    `maxRecommendedWriterTurns: ${params.maxSessionTurns}`,
    `consecutiveTonalRevisions: ${params.stateEntry?.consecutiveTonalRevisions ?? 0}`,
    `manualEditSinceLastWrite: ${params.manualEditDetected}`,
    `lastReviewFlags: ${
      params.stateEntry?.lastReviewFlags?.length
        ? params.stateEntry.lastReviewFlags.join(", ")
        : "none"
    }`,
  ];
  parts.push("=== WRITER SESSION TELEMETRY ===", telemetryLines.join("\n"));

  if (params.manualEditDetected) {
    parts.push(
      "=== MANUAL EDIT NOTICE ===",
      "Manual edit detected: the target markdown document was modified directly since the last Proser write. Call `read_doc` to respect intentional human edits; stale Writer memory will be retired.",
    );
  }

  if (params.lifecycleOverride || params.modeOverride) {
    parts.push(
      "=== CALLER LIFECYCLE HINT ===",
      `Requested lifecycle: ${params.lifecycleOverride ?? params.modeOverride}${params.targetSectionOverride ? ` (section: ${params.targetSectionOverride})` : ""}`,
    );
  }

  if (params.scan.lintIssues.length > 0) {
    parts.push(
      "=== STATIC SCAN LINT ISSUES ON CURRENT DOC ===",
      JSON.stringify(params.scan.lintIssues, null, 2),
    );
  }

  return parts.join("\n\n");
}

function hasBlockingFactualVerdict(verdicts: VerdictRecord): boolean {
  return verdicts.factual.some(
    (v) => v.status === "stale" || v.status === "unshipped" || v.status === "broken-link",
  );
}

function collectReviewFlags(postScan: ScanSnapshot | null, verdicts: VerdictRecord | null): string[] {
  const flags: string[] = [];
  if (postScan) {
    for (const issue of postScan.lintIssues) {
      flags.push(`lint:${issue.kind}`);
    }
  }
  if (verdicts) {
    for (const f of verdicts.factual) {
      if (f.status !== "verified") {
        flags.push(`factual:${f.status}`);
      }
    }
    for (const c of verdicts.coldRead) {
      if (c.status !== "ok") {
        flags.push(`cold:${c.status}`);
      }
    }
  }
  return Array.from(new Set(flags));
}

export async function scanDocument(
  repoRoot: string,
  doc: string,
): Promise<{ docSlug: string; snapshot: ScanSnapshot }> {
  const config = await loadConfig(repoRoot);
  const { slug, entry } = resolveDocEntry(config, doc);
  const snapshot = await runStaticScan(repoRoot, entry.target, resolveStaticScanOptions(config));
  await saveScanSnapshot(repoRoot, slug, snapshot);
  return { docSlug: slug, snapshot };
}

export async function planDocument(
  params: {
    repoRoot: string;
    doc: string;
    rawUserFeedback: string;
    verifiedFacts?: string;
    initMode?: InitMode;
    researchMode?: ResearchMode;
    llm: LlmClient;
  } & ModelOverrideOptions,
): Promise<{
  docSlug: string;
  planPath: string | null;
  initMode: InitMode | null;
  directive: CompileDirective;
  planDiff: string;
  manualEditDetected: boolean;
  researchQuestions: string[];
}> {
  const config = applyModelOverride(await loadConfig(params.repoRoot), params);
  const { slug, entry } = resolveDocEntry(config, params.doc);
  const researchMode = resolveResearchMode(config, params.researchMode);

  return withDocLock(params.repoRoot, slug, async () => {
    const manual = await detectManualEdit(params.repoRoot, slug, entry.target);
    const initMode = await resolveInitMode(
      params.repoRoot,
      entry.plan,
      entry.target,
      params.initMode,
    );
    const scan = await runStaticScan(
      params.repoRoot,
      entry.target,
      resolveStaticScanOptions(config),
    );
    await saveScanSnapshot(params.repoRoot, slug, scan);

    const { directive, planBefore, planAfter } = await runEditorialPlanner({
      repoRoot: params.repoRoot,
      docSlug: slug,
      docConfig: entry,
      config,
      researchMode,
      scan,
      userPrompt: buildPlannerUserPrompt({
        rawUserFeedback: params.rawUserFeedback,
        verifiedFacts: params.verifiedFacts,
        initMode,
        manualEditDetected: manual.detected,
        stateEntry: manual.stateEntry,
        maxSessionTurns: config.writer?.maxSessionTurns ?? 3,
        scan,
      }),
      llm: params.llm,
    });

    const planLabel = entry.plan ?? `.proser/plans/${slug}.plan.md`;
    return {
      docSlug: slug,
      planPath: planAfter ? planLabel : null,
      initMode,
      directive,
      planDiff: createSimpleDiff(planBefore, planAfter, planLabel),
      manualEditDetected: manual.detected,
      researchQuestions: directive.researchQuestions ?? [],
    };
  });
}

export async function compileDocument(
  params: {
    repoRoot: string;
    doc: string;
    mode?: "full" | "section";
    lifecycle?: WriterLifecycleMode;
    anchored?: boolean;
    targetSection?: string;
    steerPrompt?: string;
    background?: string;
    peerDocs?: string[];
    llm: LlmClient;
  } & ModelOverrideOptions,
): Promise<{
  docSlug: string;
  targetPath: string;
  status: "ok" | "needs_info";
  lifecycle: WriterLifecycleMode;
  turnCount: number;
  docDiff: string;
  gaps: WriterGap[];
}> {
  const config = applyModelOverride(await loadConfig(params.repoRoot), params);
  const { slug, entry } = resolveDocEntry(config, params.doc);

  return withDocLock(params.repoRoot, slug, async () => {
    const compiled = await runZeroContextWriter({
      repoRoot: params.repoRoot,
      docSlug: slug,
      docConfig: entry,
      config,
      mode: params.mode,
      lifecycle: params.lifecycle,
      anchored: params.anchored,
      targetSection: params.targetSection,
      steerPrompt: params.steerPrompt,
      background: params.background,
      peerDocs: params.peerDocs,
      llm: params.llm,
    });

    return {
      docSlug: slug,
      targetPath: entry.target,
      status: compiled.status,
      lifecycle: compiled.lifecycle,
      turnCount: compiled.turnCount,
      docDiff:
        compiled.status === "ok"
          ? createSimpleDiff(compiled.before, compiled.after, entry.target)
          : "",
      gaps: compiled.gaps,
    };
  });
}

export async function verifyDocument(
  params: {
    repoRoot: string;
    doc: string;
    llm: LlmClient;
  } & ModelOverrideOptions,
): Promise<VerdictRecord> {
  const config = applyModelOverride(await loadConfig(params.repoRoot), params);
  const { slug, entry } = resolveDocEntry(config, params.doc);
  const scan = await runStaticScan(
    params.repoRoot,
    entry.target,
    resolveStaticScanOptions(config),
  );
  await saveScanSnapshot(params.repoRoot, slug, scan);

  const factual = await runFactualVerifier({
    repoRoot: params.repoRoot,
    docSlug: slug,
    docConfig: entry,
    config,
    scan,
    llm: params.llm,
  });

  const existing = await loadVerdicts(params.repoRoot, slug);
  const record: VerdictRecord = {
    docSlug: slug,
    compiledAt: new Date().toISOString(),
    commitSha: scan.gitHead,
    factual,
    coldRead: existing?.coldRead ?? [],
  };
  await saveVerdicts(params.repoRoot, slug, record);
  return record;
}

export async function coldReadDocument(
  params: {
    repoRoot: string;
    doc: string;
    llm: LlmClient;
  } & ModelOverrideOptions,
): Promise<VerdictRecord> {
  const config = applyModelOverride(await loadConfig(params.repoRoot), params);
  const { slug, entry } = resolveDocEntry(config, params.doc);
  const coldRead = await runBlindColdReader({
    repoRoot: params.repoRoot,
    docConfig: entry,
    config,
    llm: params.llm,
  });

  const existing = await loadVerdicts(params.repoRoot, slug);
  const record: VerdictRecord = {
    docSlug: slug,
    compiledAt: new Date().toISOString(),
    commitSha: existing?.commitSha ?? null,
    factual: existing?.factual ?? [],
    coldRead,
  };
  await saveVerdicts(params.repoRoot, slug, record);
  return record;
}

export async function critiqueDocument(
  params: {
    repoRoot: string;
    doc: string;
    llm: LlmClient;
  } & ModelOverrideOptions,
): Promise<EditorialCritique> {
  const config = applyModelOverride(await loadConfig(params.repoRoot), params);
  const { slug, entry } = resolveDocEntry(config, params.doc);
  const critique = await runEditorialCritic({
    repoRoot: params.repoRoot,
    docConfig: entry,
    config,
    llm: params.llm,
  });

  const existing = await loadVerdicts(params.repoRoot, slug);
  const record: VerdictRecord = {
    docSlug: slug,
    compiledAt: new Date().toISOString(),
    commitSha: existing?.commitSha ?? null,
    factual: existing?.factual ?? [],
    coldRead: existing?.coldRead ?? [],
    critic: critique,
  };
  await saveVerdicts(params.repoRoot, slug, record);
  return critique;
}

export async function reviseDocument(options: ReviseOptions): Promise<ReviseResult> {
  const config = applyModelOverride(await loadConfig(options.repoRoot), options);
  const { slug, entry } = resolveDocEntry(config, options.doc);
  const researchMode = resolveResearchMode(config, options.researchMode);
  const scanOpts = resolveStaticScanOptions(config);

  return withDocLock(options.repoRoot, slug, async () => {
    const manual = await detectManualEdit(options.repoRoot, slug, entry.target);
    const initMode = await resolveInitMode(
      options.repoRoot,
      entry.plan,
      entry.target,
      options.initMode,
    );
    const initialScan = await runStaticScan(options.repoRoot, entry.target, scanOpts);
    await saveScanSnapshot(options.repoRoot, slug, initialScan);

    const plannerResult = await runEditorialPlanner({
      repoRoot: options.repoRoot,
      docSlug: slug,
      docConfig: entry,
      config,
      researchMode,
      scan: initialScan,
      userPrompt: buildPlannerUserPrompt({
        rawUserFeedback: options.rawUserFeedback,
        verifiedFacts: options.verifiedFacts,
        initMode,
        manualEditDetected: manual.detected,
        stateEntry: manual.stateEntry,
        maxSessionTurns: config.writer?.maxSessionTurns ?? 3,
        scan: initialScan,
        lifecycleOverride: options.lifecycleOverride,
        modeOverride: options.modeOverride,
        targetSectionOverride: options.targetSectionOverride,
      }),
      llm: options.llm,
    });

    const directive = plannerResult.directive;
    let finalPlanAfter = plannerResult.planAfter;
    const planLabel = entry.plan ?? `.proser/plans/${slug}.plan.md`;
    const norm = normalizeDirectiveLifecycle(directive);

    if (norm.kind === "none" || norm.kind === "needs_research") {
      return {
        docSlug: slug,
        targetPath: entry.target,
        planPath: finalPlanAfter ? planLabel : null,
        initMode,
        directive,
        writerLifecycle: null,
        writerTurnCount: manual.stateEntry?.writerTurnCount ?? 0,
        manualEditDetected: manual.detected,
        writerGapResolutionRan: false,
        writerGaps: [],
        autoRepairRan: false,
        planDiff: createSimpleDiff(plannerResult.planBefore, finalPlanAfter, planLabel),
        docDiff: "",
        postScan: null,
        verdicts: null,
        researchQuestions: directive.researchQuestions ?? [],
        openQuestions: directive.questions ?? [],
        suggestedGuidance: directive.suggestedGuidance ?? [],
      };
    }

    const dispatch = resolveEffectiveWriterDispatch({
      directive,
      lifecycleOverride: options.lifecycleOverride,
      modeOverride: options.modeOverride,
      targetSectionOverride: options.targetSectionOverride,
      manualEditDetected: manual.detected,
    });

    const combinedBackground = [directive.background, options.verifiedFacts]
      .filter((s): s is string => Boolean(s && s.trim()))
      .join("\n\n");

    let compileResult = await runZeroContextWriter({
      repoRoot: options.repoRoot,
      docSlug: slug,
      docConfig: entry,
      config,
      lifecycle: dispatch.lifecycle,
      anchored: dispatch.anchored,
      targetSection: dispatch.targetSection,
      steerPrompt: directive.steerPrompt,
      background: combinedBackground || undefined,
      peerDocs: directive.peerDocs,
      tonalCorrection: directive.tonalCorrection,
      llm: options.llm,
    });

    const initialDocBefore = compileResult.before;
    let writerGapResolutionRan = false;
    let openQuestions: string[] = [...(directive.questions ?? [])];
    let researchQuestions: string[] = [...(directive.researchQuestions ?? [])];
    const suggestedGuidance = [...(directive.suggestedGuidance ?? [])];

    // Bounded 1-cycle gap resolution when Writer flags blocking missing info.
    if (compileResult.status === "needs_info") {
      writerGapResolutionRan = true;
      const gapPlan = await runEditorialPlanner({
        repoRoot: options.repoRoot,
        docSlug: slug,
        docConfig: entry,
        config,
        researchMode,
        scan: initialScan,
        userPrompt: [
          "=== WRITER MISSING-INFO REPORT (1 bounded retry) ===",
          researchMode === "host"
            ? "The Writer flagged blocking information gaps and did not modify the document. Supply the missing context via `background`/plan if you already know it, OR return `mode: \"needs_research\"` with `researchQuestions` for the host coding agent, OR `mode: \"none\"` with `questions` for the user."
            : "The Writer flagged blocking information gaps and did not modify the document. Call `research_code` to gather missing facts, links, or snippets and supply them via `background`/plan, OR return `mode: \"none\"` with `questions` if a human decision is needed.",
          JSON.stringify(compileResult.gaps, null, 2),
        ].join("\n\n"),
        llm: options.llm,
      });

      finalPlanAfter = gapPlan.planAfter;
      if (gapPlan.directive.questions?.length) {
        openQuestions = [...openQuestions, ...gapPlan.directive.questions];
      }
      if (gapPlan.directive.researchQuestions?.length) {
        researchQuestions = [...researchQuestions, ...gapPlan.directive.researchQuestions];
      }
      if (gapPlan.directive.suggestedGuidance?.length) {
        suggestedGuidance.push(...gapPlan.directive.suggestedGuidance);
      }

      const gapNorm = normalizeDirectiveLifecycle(gapPlan.directive);
      if (gapNorm.kind === "none" || gapNorm.kind === "needs_research") {
        return {
          docSlug: slug,
          targetPath: entry.target,
          planPath: finalPlanAfter ? planLabel : null,
          initMode,
          directive: gapPlan.directive,
          writerLifecycle: null,
          writerTurnCount: manual.stateEntry?.writerTurnCount ?? 0,
          manualEditDetected: manual.detected,
          writerGapResolutionRan,
          writerGaps: compileResult.gaps,
          autoRepairRan: false,
          planDiff: createSimpleDiff(plannerResult.planBefore, finalPlanAfter, planLabel),
          docDiff: "",
          postScan: null,
          verdicts: null,
          researchQuestions,
          openQuestions,
          suggestedGuidance,
        };
      }

      const gapDispatch = resolveEffectiveWriterDispatch({
        directive: gapPlan.directive,
        manualEditDetected: manual.detected,
      });
      const gapBackground = [gapPlan.directive.background, combinedBackground]
        .filter((s): s is string => Boolean(s && s.trim()))
        .join("\n\n");

      compileResult = await runZeroContextWriter({
        repoRoot: options.repoRoot,
        docSlug: slug,
        docConfig: entry,
        config,
        lifecycle: gapDispatch.lifecycle,
        anchored: gapDispatch.anchored,
        targetSection: gapDispatch.targetSection,
        steerPrompt: gapPlan.directive.steerPrompt ?? directive.steerPrompt,
        background: gapBackground || undefined,
        peerDocs: gapPlan.directive.peerDocs ?? directive.peerDocs,
        tonalCorrection: gapPlan.directive.tonalCorrection,
        llm: options.llm,
      });

      if (compileResult.status === "needs_info") {
        return {
          docSlug: slug,
          targetPath: entry.target,
          planPath: finalPlanAfter ? planLabel : null,
          initMode,
          directive: gapPlan.directive,
          writerLifecycle: null,
          writerTurnCount: manual.stateEntry?.writerTurnCount ?? 0,
          manualEditDetected: manual.detected,
          writerGapResolutionRan,
          writerGaps: compileResult.gaps,
          autoRepairRan: false,
          planDiff: createSimpleDiff(plannerResult.planBefore, finalPlanAfter, planLabel),
          docDiff: "",
          postScan: null,
          verdicts: null,
          researchQuestions,
          openQuestions: [
            ...openQuestions,
            ...compileResult.gaps.map((g) => g.question),
          ],
          suggestedGuidance,
        };
      }
    }

    let latestDocAfter = compileResult.after;
    let writerGaps: WriterGap[] = compileResult.gaps;
    let finalLifecycle: WriterLifecycleMode = compileResult.lifecycle;
    let finalTurnCount = compileResult.turnCount;

    // Deterministic post-write output scan always runs (0 tokens).
    let postScan = await runStaticScan(options.repoRoot, entry.target, scanOpts);
    await saveScanSnapshot(options.repoRoot, slug, postScan);

    const runVerify = options.skipVerify
      ? false
      : (options.runVerify ?? config.review?.verifier ?? false);
    const runColdRead = options.skipVerify
      ? false
      : (options.runColdRead ?? config.review?.coldReader ?? false);
    const allowAutoRepair = options.autoRepair ?? config.review?.autoRepair ?? false;

    let verdicts: VerdictRecord | null = null;
    let autoRepairRan = false;

    if (runVerify || runColdRead) {
      const [factual, coldRead] = await Promise.all([
        runVerify
          ? runFactualVerifier({
              repoRoot: options.repoRoot,
              docSlug: slug,
              docConfig: entry,
              config,
              scan: postScan,
              llm: options.llm,
            })
          : Promise.resolve([]),
        runColdRead
          ? runBlindColdReader({
              repoRoot: options.repoRoot,
              docConfig: entry,
              config,
              llm: options.llm,
            })
          : Promise.resolve([]),
      ]);

      verdicts = {
        docSlug: slug,
        compiledAt: new Date().toISOString(),
        commitSha: postScan.gitHead,
        factual,
        coldRead,
      };
      await saveVerdicts(options.repoRoot, slug, verdicts);

      // Opt-in bounded 1-cycle factual auto-repair (non-blocking by default).
      if (allowAutoRepair && runVerify && hasBlockingFactualVerdict(verdicts)) {
        autoRepairRan = true;
        const blocking = verdicts.factual.filter(
          (v) =>
            v.status === "stale" ||
            v.status === "unshipped" ||
            v.status === "broken-link",
        );

        const repairPlan = await runEditorialPlanner({
          repoRoot: options.repoRoot,
          docSlug: slug,
          docConfig: entry,
          config,
          researchMode,
          scan: postScan,
          userPrompt: [
            "=== FACTUAL VERIFIER AUTO-REPAIR REQUEST (1 bounded retry) ===",
            "The Factual Verifier flagged inaccurate claims or broken links in the latest draft. Fix the underlying facts cleanly without bolting apologetic disclaimers onto the prose, then return a compile directive.",
            JSON.stringify(blocking, null, 2),
          ].join("\n\n"),
          llm: options.llm,
        });

        finalPlanAfter = repairPlan.planAfter;
        const repairNorm = normalizeDirectiveLifecycle(repairPlan.directive);
        if (repairNorm.kind === "write") {
          const repairDispatch = resolveEffectiveWriterDispatch({
            directive: repairPlan.directive,
            manualEditDetected: false,
          });
          const repairCompile = await runZeroContextWriter({
            repoRoot: options.repoRoot,
            docSlug: slug,
            docConfig: entry,
            config,
            lifecycle: repairDispatch.lifecycle,
            anchored: repairDispatch.anchored,
            targetSection: repairDispatch.targetSection,
            steerPrompt: repairPlan.directive.steerPrompt,
            background: repairPlan.directive.background,
            peerDocs: repairPlan.directive.peerDocs,
            llm: options.llm,
          });
          if (repairCompile.status === "ok") {
            latestDocAfter = repairCompile.after;
            writerGaps = repairCompile.gaps;
            finalLifecycle = repairCompile.lifecycle;
            finalTurnCount = repairCompile.turnCount;
          }

          postScan = await runStaticScan(options.repoRoot, entry.target, scanOpts);
          await saveScanSnapshot(options.repoRoot, slug, postScan);

          const [reFactual, reColdRead] = await Promise.all([
            runFactualVerifier({
              repoRoot: options.repoRoot,
              docSlug: slug,
              docConfig: entry,
              config,
              scan: postScan,
              llm: options.llm,
            }),
            runColdRead
              ? runBlindColdReader({
                  repoRoot: options.repoRoot,
                  docConfig: entry,
                  config,
                  llm: options.llm,
                })
              : Promise.resolve([]),
          ]);

          verdicts = {
            docSlug: slug,
            compiledAt: new Date().toISOString(),
            commitSha: postScan.gitHead,
            factual: reFactual,
            coldRead: reColdRead,
          };
          await saveVerdicts(options.repoRoot, slug, verdicts);
        }
      }
    }

    // Persist latest review flags into state telemetry for the Editorial agent's next lifecycle decision.
    const latestState = await loadState(options.repoRoot);
    if (latestState.docs[slug]) {
      latestState.docs[slug].lastReviewFlags = collectReviewFlags(postScan, verdicts);
      await saveState(options.repoRoot, latestState);
    }

    return {
      docSlug: slug,
      targetPath: entry.target,
      planPath: finalPlanAfter ? planLabel : null,
      initMode,
      directive,
      writerLifecycle: finalLifecycle,
      writerTurnCount: finalTurnCount,
      manualEditDetected: manual.detected,
      writerGapResolutionRan,
      writerGaps,
      autoRepairRan,
      planDiff: createSimpleDiff(plannerResult.planBefore, finalPlanAfter, planLabel),
      docDiff: createSimpleDiff(initialDocBefore, latestDocAfter, entry.target),
      postScan,
      verdicts,
      researchQuestions,
      openQuestions,
      suggestedGuidance,
    };
  });
}

export async function getWorkspaceStatus(
  repoRoot: string,
  doc?: string,
): Promise<{
  defaults: { provider?: string; model?: string };
  researchMode: ResearchMode;
  docs: Array<{
    slug: string;
    target: string;
    surface: string;
    plan: string | null;
    planExists: boolean;
    lastCompiledAt: string | null;
    writerTurnCount: number;
    consecutiveTonalRevisions: number;
    lastReviewFlags: string[];
    manualEditDetected: boolean;
    latestVerdicts: VerdictRecord | null;
  }>;
}> {
  const config = await loadConfig(repoRoot);
  const state = await loadState(repoRoot);
  const entries = doc
    ? [resolveDocEntry(config, doc)]
    : Object.entries(config.docs).map(([slug, entry]) => ({ slug, entry }));

  const docs = await Promise.all(
    entries.map(async ({ slug, entry }) => {
      const planText = entry.plan
        ? await readTextIfExists(path.resolve(repoRoot, entry.plan))
        : null;
      const manual = await detectManualEdit(repoRoot, slug, entry.target);
      const latestVerdicts = await loadVerdicts(repoRoot, slug);
      const st = state.docs[slug];
      return {
        slug,
        target: entry.target,
        surface: entry.surface,
        plan: entry.plan ?? null,
        planExists: planText !== null,
        lastCompiledAt: st?.lastCompiledAt ?? null,
        writerTurnCount: st?.writerTurnCount ?? 0,
        consecutiveTonalRevisions: st?.consecutiveTonalRevisions ?? 0,
        lastReviewFlags: st?.lastReviewFlags ?? [],
        manualEditDetected: manual.detected,
        latestVerdicts,
      };
    }),
  );

  return {
    defaults: config.defaults,
    researchMode: resolveResearchMode(config),
    docs,
  };
}

export async function lintDocument(params: { repoRoot: string; doc: string; llm: LlmClient } & ModelOverrideOptions) {
  const config = applyModelOverride(await loadConfig(params.repoRoot), params);
  const { entry } = resolveDocEntry(config, params.doc);
  return runLintPipeline({ ...params, config, docConfig: entry });
}
