import path from "node:path";
import { runBlindColdReader } from "../roles/cold-reader.js";
import { runEditorialPlanner } from "../roles/planner.js";
import { runFactualVerifier } from "../roles/verifier.js";
import { runZeroContextWriter } from "../roles/writer.js";
import { runStaticScan } from "../scanner/static-scanner.js";
import type {
  CompileDirective,
  InitMode,
  LlmClient,
  ModelOverrideOptions,
  ReviseOptions,
  ReviseResult,
  ScanSnapshot,
  VerdictRecord,
  WriterGap,
} from "../types.js";
import { applyModelOverride, loadConfig, resolveDocEntry } from "../workspace/config.js";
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
  saveVerdicts,
} from "../workspace/state.js";

async function detectManualEdit(
  repoRoot: string,
  docSlug: string,
  targetRelPath: string,
): Promise<{ detected: boolean; currentContent: string | null }> {
  const state = await loadState(repoRoot);
  const entry = state.docs[docSlug];
  const currentContent = await readTextIfExists(path.resolve(repoRoot, targetRelPath));
  if (!entry || currentContent === null) {
    return { detected: false, currentContent };
  }
  const currentHash = sha256(currentContent);
  return {
    detected: currentHash !== entry.lastCompiledHash,
    currentContent,
  };
}

async function resolveInitMode(
  repoRoot: string,
  planRelPath: string,
  targetRelPath: string,
  requested?: InitMode,
): Promise<InitMode | null> {
  const existingPlan = await readTextIfExists(path.resolve(repoRoot, planRelPath));
  if (existingPlan !== null && existingPlan.trim().length > 0) {
    return null;
  }
  if (requested) {
    return requested;
  }
  const existingDoc = await readTextIfExists(path.resolve(repoRoot, targetRelPath));
  return existingDoc !== null && existingDoc.trim().length > 0 ? "adopt" : "fresh";
}

function buildPlannerUserPrompt(params: {
  rawUserFeedback: string;
  verifiedFacts?: string;
  initMode: InitMode | null;
  manualEditDetected: boolean;
  scan: ScanSnapshot;
  modeOverride?: "full" | "section";
  targetSectionOverride?: string;
}): string {
  const parts: string[] = [];

  if (params.initMode === "adopt") {
    parts.push(
      "=== INITIALIZATION MODE: ADOPT EXISTING DOCUMENT ===",
      "No plan exists yet, but the target document already exists. Call `read_doc` first and faithfully reconstitute its existing sections, proof artifacts, positioning, and verbatim brand/legal elements (into `## Preserved anchors`) before applying the user's requested changes. Do not silently drop existing snippets, tables, logos, or legal footers unless the user explicitly asks to remove them.",
    );
  } else if (params.initMode === "fresh") {
    parts.push(
      "=== INITIALIZATION MODE: FRESH DOCUMENT ===",
      "No plan exists yet. Author a fresh document plan from the codebase and the user's feedback, calling `research_code` as needed for verified facts and minimal proof snippets.",
    );
  }

  parts.push("=== VERBATIM USER FEEDBACK ===", params.rawUserFeedback);

  if (params.verifiedFacts) {
    parts.push("=== VERIFIED FACTUAL DELTAS FROM HOST ===", params.verifiedFacts);
  }

  if (params.manualEditDetected) {
    parts.push(
      "=== MANUAL EDIT NOTICE ===",
      "Manual edit detected: the target markdown document was modified directly since the last Proser compile. Call `read_doc` to inspect any intentional human changes and absorb them into the plan (or choose `section` mode to preserve untouched human-edited sections).",
    );
  }

  if (params.modeOverride) {
    parts.push(
      "=== CALLER COMPILE HINT ===",
      `Requested mode: ${params.modeOverride}${params.targetSectionOverride ? ` (section: ${params.targetSectionOverride})` : ""}`,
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

export async function scanDocument(
  repoRoot: string,
  doc: string,
): Promise<{ docSlug: string; snapshot: ScanSnapshot }> {
  const config = await loadConfig(repoRoot);
  const { slug, entry } = resolveDocEntry(config, doc);
  const snapshot = await runStaticScan(repoRoot, entry.target);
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
    llm: LlmClient;
  } & ModelOverrideOptions,
): Promise<{
  docSlug: string;
  planPath: string;
  initMode: InitMode | null;
  directive: CompileDirective;
  planDiff: string;
  manualEditDetected: boolean;
}> {
  const config = applyModelOverride(await loadConfig(params.repoRoot), params);
  const { slug, entry } = resolveDocEntry(config, params.doc);

  return withDocLock(params.repoRoot, slug, async () => {
    const manual = await detectManualEdit(params.repoRoot, slug, entry.target);
    const initMode = await resolveInitMode(
      params.repoRoot,
      entry.plan,
      entry.target,
      params.initMode,
    );
    const scan = await runStaticScan(params.repoRoot, entry.target);
    await saveScanSnapshot(params.repoRoot, slug, scan);

    const { directive, planBefore, planAfter } = await runEditorialPlanner({
      repoRoot: params.repoRoot,
      docSlug: slug,
      docConfig: entry,
      config,
      scan,
      userPrompt: buildPlannerUserPrompt({
        rawUserFeedback: params.rawUserFeedback,
        verifiedFacts: params.verifiedFacts,
        initMode,
        manualEditDetected: manual.detected,
        scan,
      }),
      llm: params.llm,
    });

    return {
      docSlug: slug,
      planPath: entry.plan,
      initMode,
      directive,
      planDiff: createSimpleDiff(planBefore, planAfter, entry.plan),
      manualEditDetected: manual.detected,
    };
  });
}

export async function compileDocument(
  params: {
    repoRoot: string;
    doc: string;
    mode?: "full" | "section";
    targetSection?: string;
    llm: LlmClient;
  } & ModelOverrideOptions,
): Promise<{
  docSlug: string;
  targetPath: string;
  status: "ok" | "needs_info";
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
      mode: params.mode ?? "full",
      targetSection: params.targetSection,
      llm: params.llm,
    });

    return {
      docSlug: slug,
      targetPath: entry.target,
      status: compiled.status,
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
  const scan = await runStaticScan(params.repoRoot, entry.target);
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

export async function reviseDocument(options: ReviseOptions): Promise<ReviseResult> {
  const config = applyModelOverride(await loadConfig(options.repoRoot), options);
  const { slug, entry } = resolveDocEntry(config, options.doc);

  return withDocLock(options.repoRoot, slug, async () => {
    const manual = await detectManualEdit(options.repoRoot, slug, entry.target);
    const initMode = await resolveInitMode(
      options.repoRoot,
      entry.plan,
      entry.target,
      options.initMode,
    );
    const initialScan = await runStaticScan(options.repoRoot, entry.target);
    await saveScanSnapshot(options.repoRoot, slug, initialScan);

    const plannerResult = await runEditorialPlanner({
      repoRoot: options.repoRoot,
      docSlug: slug,
      docConfig: entry,
      config,
      scan: initialScan,
      userPrompt: buildPlannerUserPrompt({
        rawUserFeedback: options.rawUserFeedback,
        verifiedFacts: options.verifiedFacts,
        initMode,
        manualEditDetected: manual.detected,
        scan: initialScan,
        modeOverride: options.modeOverride,
        targetSectionOverride: options.targetSectionOverride,
      }),
      llm: options.llm,
    });

    const directive = plannerResult.directive;
    let finalPlanAfter = plannerResult.planAfter;

    if (directive.mode === "none") {
      return {
        docSlug: slug,
        targetPath: entry.target,
        planPath: entry.plan,
        initMode,
        directive,
        manualEditDetected: manual.detected,
        writerGapResolutionRan: false,
        writerGaps: [],
        autoRepairRan: false,
        planDiff: createSimpleDiff(plannerResult.planBefore, finalPlanAfter, entry.plan),
        docDiff: "",
        verdicts: null,
        openQuestions: directive.questions ?? [],
      };
    }

    const compileMode = options.modeOverride ?? directive.mode;
    const targetSection = options.targetSectionOverride ?? directive.targetSection;

    let compileResult = await runZeroContextWriter({
      repoRoot: options.repoRoot,
      docSlug: slug,
      docConfig: entry,
      config,
      mode: compileMode,
      targetSection,
      llm: options.llm,
    });

    const initialDocBefore = compileResult.before;
    let writerGapResolutionRan = false;
    let openQuestions: string[] = [...(directive.questions ?? [])];

    // Bounded 1-cycle gap resolution when Writer flags blocking missing info.
    if (compileResult.status === "needs_info") {
      writerGapResolutionRan = true;
      const gapPlan = await runEditorialPlanner({
        repoRoot: options.repoRoot,
        docSlug: slug,
        docConfig: entry,
        config,
        scan: initialScan,
        userPrompt: [
          "=== WRITER MISSING-INFO REPORT (1 bounded retry) ===",
          "The Zero-Context Writer flagged blocking information gaps and did not write the document. Call `research_code` to gather missing facts, links, or snippets and update the plan, OR return `mode: \"none\"` with `questions` if a human decision is needed.",
          JSON.stringify(compileResult.gaps, null, 2),
        ].join("\n\n"),
        llm: options.llm,
      });

      finalPlanAfter = gapPlan.planAfter;
      if (gapPlan.directive.questions?.length) {
        openQuestions = [...openQuestions, ...gapPlan.directive.questions];
      }

      if (gapPlan.directive.mode === "none") {
        return {
          docSlug: slug,
          targetPath: entry.target,
          planPath: entry.plan,
          initMode,
          directive: gapPlan.directive,
          manualEditDetected: manual.detected,
          writerGapResolutionRan,
          writerGaps: compileResult.gaps,
          autoRepairRan: false,
          planDiff: createSimpleDiff(plannerResult.planBefore, finalPlanAfter, entry.plan),
          docDiff: "",
          verdicts: null,
          openQuestions,
        };
      }

      compileResult = await runZeroContextWriter({
        repoRoot: options.repoRoot,
        docSlug: slug,
        docConfig: entry,
        config,
        mode: gapPlan.directive.mode,
        targetSection: gapPlan.directive.targetSection,
        llm: options.llm,
      });

      if (compileResult.status === "needs_info") {
        return {
          docSlug: slug,
          targetPath: entry.target,
          planPath: entry.plan,
          initMode,
          directive: gapPlan.directive,
          manualEditDetected: manual.detected,
          writerGapResolutionRan,
          writerGaps: compileResult.gaps,
          autoRepairRan: false,
          planDiff: createSimpleDiff(plannerResult.planBefore, finalPlanAfter, entry.plan),
          docDiff: "",
          verdicts: null,
          openQuestions: [
            ...openQuestions,
            ...compileResult.gaps.map((g) => g.question),
          ],
        };
      }
    }

    let latestDocAfter = compileResult.after;
    let writerGaps: WriterGap[] = compileResult.gaps;
    let verdicts: VerdictRecord | null = null;
    let autoRepairRan = false;

    if (!options.skipVerify) {
      const postScan = await runStaticScan(options.repoRoot, entry.target);
      await saveScanSnapshot(options.repoRoot, slug, postScan);

      const [factual, coldRead] = await Promise.all([
        runFactualVerifier({
          repoRoot: options.repoRoot,
          docSlug: slug,
          docConfig: entry,
          config,
          scan: postScan,
          llm: options.llm,
        }),
        runBlindColdReader({
          repoRoot: options.repoRoot,
          docConfig: entry,
          config,
          llm: options.llm,
        }),
      ]);

      verdicts = {
        docSlug: slug,
        compiledAt: new Date().toISOString(),
        commitSha: postScan.gitHead,
        factual,
        coldRead,
      };
      await saveVerdicts(options.repoRoot, slug, verdicts);

      // Bounded to 1 auto-repair cycle for stale/unshipped/broken-link factual verdicts.
      if (hasBlockingFactualVerdict(verdicts)) {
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
          scan: postScan,
          userPrompt: [
            "=== FACTUAL VERIFIER AUTO-REPAIR REQUEST (1 bounded retry) ===",
            "The Factual Verifier flagged inaccurate claims or broken links in the latest compile. Update the plan cleanly (or verify via research_code) without bolting apologetic disclaimers onto the prose, then return a compile directive.",
            JSON.stringify(blocking, null, 2),
          ].join("\n\n"),
          llm: options.llm,
        });

        finalPlanAfter = repairPlan.planAfter;
        if (repairPlan.directive.mode !== "none") {
          const repairCompile = await runZeroContextWriter({
            repoRoot: options.repoRoot,
            docSlug: slug,
            docConfig: entry,
            config,
            mode: repairPlan.directive.mode,
            targetSection: repairPlan.directive.targetSection,
            llm: options.llm,
          });
          if (repairCompile.status === "ok") {
            latestDocAfter = repairCompile.after;
            writerGaps = repairCompile.gaps;
          }

          const repairScan = await runStaticScan(options.repoRoot, entry.target);
          await saveScanSnapshot(options.repoRoot, slug, repairScan);

          const [reFactual, reColdRead] = await Promise.all([
            runFactualVerifier({
              repoRoot: options.repoRoot,
              docSlug: slug,
              docConfig: entry,
              config,
              scan: repairScan,
              llm: options.llm,
            }),
            runBlindColdReader({
              repoRoot: options.repoRoot,
              docConfig: entry,
              config,
              llm: options.llm,
            }),
          ]);

          verdicts = {
            docSlug: slug,
            compiledAt: new Date().toISOString(),
            commitSha: repairScan.gitHead,
            factual: reFactual,
            coldRead: reColdRead,
          };
          await saveVerdicts(options.repoRoot, slug, verdicts);
        }
      }
    }

    return {
      docSlug: slug,
      targetPath: entry.target,
      planPath: entry.plan,
      initMode,
      directive,
      manualEditDetected: manual.detected,
      writerGapResolutionRan,
      writerGaps,
      autoRepairRan,
      planDiff: createSimpleDiff(plannerResult.planBefore, finalPlanAfter, entry.plan),
      docDiff: createSimpleDiff(initialDocBefore, latestDocAfter, entry.target),
      verdicts,
      openQuestions,
    };
  });
}

export async function getWorkspaceStatus(
  repoRoot: string,
  doc?: string,
): Promise<{
  defaults: { provider?: string; model?: string };
  docs: Array<{
    slug: string;
    target: string;
    surface: string;
    plan: string;
    planExists: boolean;
    lastCompiledAt: string | null;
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
      const planText = await readTextIfExists(path.resolve(repoRoot, entry.plan));
      const manual = await detectManualEdit(repoRoot, slug, entry.target);
      const latestVerdicts = await loadVerdicts(repoRoot, slug);
      return {
        slug,
        target: entry.target,
        surface: entry.surface,
        plan: entry.plan,
        planExists: planText !== null,
        lastCompiledAt: state.docs[slug]?.lastCompiledAt ?? null,
        manualEditDetected: manual.detected,
        latestVerdicts,
      };
    }),
  );

  return {
    defaults: config.defaults,
    docs,
  };
}
