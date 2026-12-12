import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { runEditorialCritic } from "../roles/critic.js";
import { parseWriterOutput, runZeroContextWriter } from "../roles/writer.js";
import { runStaticScan } from "../scanner/static-scanner.js";
import type { LlmClient, LlmResponse, ProserConfig, ProseTelemetryReport } from "../types.js";
import { resolveLayeredGuides, resolveRoleConfig } from "../workspace/config.js";
import { appendSessionMessages, getWriterSessionName, loadSessionMessages } from "../workspace/session.js";
import { readTextIfExists, sha256, withDocLock, writeFileAtomic } from "../workspace/fs.js";
import { eligibleJudges, JUDGE_CALIBRATION_THRESHOLD, judgePairwise, judgePanelKey } from "./judge.js";
import type { calibrateJudge, PairwiseOptions } from "./judge.js";
import { EVAL_VARIANTS } from "./types.js";
import type { EvalDraft, EvalFixture, EvalModel, EvalTrack, EvalVariantId, FixtureCritiqueTurn, TurnDepthBucket } from "./types.js";

const BUILT_INS = EVAL_VARIANTS.slice(0, 3);
const CACHE_VERSION = 3;

export interface EvalExecutionContext {
  fixture: EvalFixture;
  track: EvalTrack;
  turn: number;
  previousDraft?: string;
  previousResult?: EvalDraft;
  critiques: readonly FixtureCritiqueTurn[];
  repoRoot: string;
  scratchDir: string;
  config: ProserConfig;
  llm: LlmClient;
}

export interface EvalVariantExecutor {
  cacheKey: string;
  execute(context: EvalExecutionContext): Promise<EvalDraft>;
}

type Calibration = Awaited<ReturnType<typeof calibrateJudge>>;
type Judgment = Awaited<ReturnType<typeof judgePairwise>>;

export interface RunEvalOptions {
  repoRoot: string;
  config: ProserConfig;
  fixtures: readonly EvalFixture[];
  variants?: readonly EvalVariantId[];
  track?: EvalTrack | "both";
  maxFixtures?: number;
  maxTokens?: number;
  runId?: string;
  calibration: Calibration;
  judges: readonly EvalModel[];
  generatorModels?: readonly EvalModel[];
  executors?: Partial<Record<EvalVariantId, EvalVariantExecutor>>;
  llm: LlmClient;
}

interface Candidate extends EvalDraft {
  fixtureId: string;
  track: EvalTrack;
  turn: number;
  variant: EvalVariantId;
  telemetry: ProseTelemetryReport;
  failedChecks: string[];
  modelTokens: number;
}

export interface EvalBattle {
  id: string;
  fixtureId: string;
  surface: string;
  track: EvalTrack;
  turn: number;
  depth?: TurnDepthBucket;
  kind: "variants" | "fork-fresh";
  a: { label: string; draft: string };
  b: { label: string; draft: string };
  judgment: Judgment;
}

export class EvalBudgetExhausted extends Error {
  constructor() {
    super("The next model request exceeds the remaining eval token budget.");
  }
}

function nonnegativeLimit(value: number | undefined, name: string, fallback: number) {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error(`${name} must be a nonnegative safe integer.`);
  return limit;
}

function fingerprint(value: unknown) {
  return sha256(JSON.stringify(value));
}

async function cachedJson<T>(file: string): Promise<T | undefined> {
  const raw = await readTextIfExists(file);
  return raw === null ? undefined : JSON.parse(raw) as T;
}

async function saveJson(file: string, value: unknown) {
  await writeFileAtomic(file, JSON.stringify(value, null, 2) + "\n");
}

export function createEvalBudget(llm: LlmClient, maxTokens?: number) {
  const limit = nonnegativeLimit(maxTokens, "maxTokens", 200_000);
  const cost = { reservedTokens: 0, uncachedTokens: 0, cachedTokens: 0, requests: 0, cacheHits: 0 };
  const tokens = (response: LlmResponse, reservation: number) => response.usage?.totalTokens ?? reservation;
  return {
    cost,
    forStage(cacheDir: string, stage: string) {
      let call = 0;
      const files = new Set<string>();
      let modelTokens = 0;
      const client: LlmClient = {
        async complete(request) {
          const { messages, ...rest } = request;
          const maxOutput = request.maxTokens ?? (request.role === "writer" ? 4096 : 1600);
          const payload = {
            ...rest, maxTokens: maxOutput,
            messages: messages.map(({ timestamp: _timestamp, ...message }) => message),
          };
          const file = path.join(cacheDir, `request-${fingerprint([stage, call++, payload])}.json`);
          files.add(file);
          const cached = await cachedJson<{ response: LlmResponse; reservation: number }>(file);
          if (cached) {
            cost.cacheHits++;
            const used = tokens(cached.response, cached.reservation);
            cost.cachedTokens += used;
            modelTokens += used;
            return cached.response;
          }
          const reservation = Buffer.byteLength(JSON.stringify(payload), "utf8") + 256 + maxOutput;
          if (reservation > limit - cost.reservedTokens) throw new EvalBudgetExhausted();
          cost.reservedTokens += reservation;
          cost.requests++;
          const response = await llm.complete({ ...request, maxTokens: maxOutput });
          const used = tokens(response, reservation);
          cost.uncachedTokens += used;
          modelTokens += used;
          cost.reservedTokens += Math.max(0, used - reservation);
          if (response.stopReason === "stop" && response.toolCalls.length === 0) {
            await saveJson(file, { response, reservation });
          }
          return response;
        },
      };
      return {
        async run<T>(action: (client: LlmClient) => Promise<T>) {
          try {
            const value = await action(client);
            return { value, modelTokens };
          } catch (error) {
            if (!(error instanceof EvalBudgetExhausted)) {
              await Promise.all([...files].map((file) => rm(file, { force: true })));
            }
            throw error;
          }
        },
      };
    },
  };
}

function brief(fixture: EvalFixture) {
  return JSON.stringify({
    audience: fixture.audience, goal: fixture.goal, facts: fixture.facts,
    lockedInvariants: fixture.trackA.lockedInvariants,
  });
}

async function scanDraft(root: string, markdown: string, fixture: EvalFixture) {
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

function builtin(variant: EvalVariantId): EvalVariantExecutor {
  return {
    cacheKey: variant,
    async execute({ fixture, track, previousDraft, previousResult, critiques, scratchDir, config, llm }) {
      const model = resolveRoleConfig(config, "writer");
      const steerPrompt = track === "A" ? fixture.trackA.prompt : critiques.at(-1)!.userCritiqueVerbatim;
      const background = brief(fixture);
      const docConfig = { target: "draft.md", plan: "plan.md", exemplar: "exemplar.txt", surface: fixture.surface };
      const safeConfig = { ...config, writer: { allowCodeRead: false, includeFullPeerDocs: false } };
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
      await writeFileAtomic(path.join(scratchDir, "exemplar.txt"), fixture.goldenExemplar);
      if (previousDraft !== undefined) await writeFileAtomic(path.join(scratchDir, "draft.md"), previousDraft);
      const compressed = variant === "v2_compressed_reviewer";
      const writerParams = {
        repoRoot: scratchDir, docSlug: "eval", docConfig, config: safeConfig,
        llm: {
          async complete(request: Parameters<LlmClient["complete"]>[0]) {
            const response = await llm.complete(request);
            if (response.stopReason !== "stop" || response.toolCalls.length) {
              throw new Error(`Eval ${request.role} did not finish its response.`);
            }
            return response;
          },
        },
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
      const { telemetry } = await scanDraft(scratchDir, draft.after, fixture);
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

function turnDepth(critique: FixtureCritiqueTurn, history: readonly FixtureCritiqueTurn[]): TurnDepthBucket {
  if (critique.turn >= 13 || history.filter((turn) => turn.tensionAxis && turn.tensionAxis === critique.tensionAxis).length >= 2) return "late";
  return critique.turnDepthBucket ?? (critique.turn <= 5 ? "early" : "mid");
}

function summarize(candidates: Candidate[], battles: EvalBattle[]) {
  const forkVsFresh = {
    early: { fork: 0, fresh: 0, tie: 0, forkWinRate: null as number | null },
    mid: { fork: 0, fresh: 0, tie: 0, forkWinRate: null as number | null },
    late: { fork: 0, fresh: 0, tie: 0, forkWinRate: null as number | null },
  };
  for (const battle of battles) {
    if (battle.kind !== "fork-fresh" || !battle.depth) continue;
    const bucket = forkVsFresh[battle.depth];
    bucket[battle.judgment.winner === "A" ? "fork" : battle.judgment.winner === "B" ? "fresh" : "tie"]++;
    bucket.forkWinRate = bucket.fork / (bucket.fork + bucket.fresh + bucket.tie);
  }
  const paired = candidates.flatMap(({ forkFresh }) => forkFresh ? [forkFresh] : []);
  const collapsed = paired.filter(({ fork, fresh, collapsed }) =>
    collapsed ?? fork.replace(/\s+/gu, " ").trim() === fresh.replace(/\s+/gu, " ").trim()).length;
  let tp = 0, fp = 0, fn = 0;
  const firstConvergence = new Map<string, number>();
  for (const candidate of candidates) {
    if (candidate.track === "B" && candidate.converged && candidate.failedChecks.length === 0) {
      const key = `${candidate.fixtureId}/${candidate.variant}`;
      if (!firstConvergence.has(key)) firstConvergence.set(key, candidate.turn);
    }
    if (!candidate.triage) continue;
    const predicted = new Set(candidate.triage.predictedTags);
    const actual = new Set(candidate.triage.actualTags);
    for (const tag of predicted) actual.has(tag) ? tp++ : fp++;
    for (const tag of actual) if (!predicted.has(tag)) fn++;
  }
  return {
    forkVsFresh,
    draftCollapse: { collapsed, total: paired.length, rate: paired.length ? collapsed / paired.length : null },
    classifierTriage: { tp, fp, fn, precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null },
    convergenceTurns: Object.fromEntries(firstConvergence),
  };
}

export async function runEvalMatrix(options: RunEvalOptions) {
  const { repoRoot, config, calibration } = options;
  const variants = [...new Set(options.variants ?? BUILT_INS)];
  const executors = variants.map((variant) => {
    const adapter = options.executors?.[variant];
    if (adapter) return adapter;
    if (BUILT_INS.includes(variant)) return builtin(variant);
    throw new Error(`Variant ${variant} requires an eval executor adapter.`);
  });
  const nativeVariants = variants.filter((variant) => !options.executors?.[variant]);
  const generatorModels = [...options.generatorModels ?? []];
  if (nativeVariants.length) generatorModels.push(resolveRoleConfig(config, "writer"));
  if (nativeVariants.includes("v2_compressed_reviewer")) generatorModels.push(resolveRoleConfig(config, "critic"));
  const judges = eligibleJudges(options.judges, generatorModels);
  if (!calibration.passed || calibration.agreementPercent < JUDGE_CALIBRATION_THRESHOLD ||
      calibration.pairCount < 1 || calibration.panelKey !== judgePanelKey(judges)) {
    throw new Error("Run holdout calibration with this judge panel and reach at least 85% agreement before running the matrix.");
  }
  const runId = options.runId ?? "default";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(runId)) throw new Error("Invalid eval run ID.");
  const track = options.track ?? "both";
  const fixtures = options.fixtures.filter((fixture) => track === "both" || fixture.tracks.includes(track))
    .slice(0, nonnegativeLimit(options.maxFixtures, "maxFixtures", Number.MAX_SAFE_INTEGER));
  const runDir = path.join(repoRoot, ".proser", "evals", runId);
  const cacheDir = path.join(runDir, "cache");
  const budget = createEvalBudget(options.llm, options.maxTokens);
  return withDocLock(repoRoot, `eval-${runId}`, async () => {
    await mkdir(cacheDir, { recursive: true });
    const candidates: Candidate[] = [];
    const battles: EvalBattle[] = [];
    let candidateCacheHits = 0;
    let battleCacheHits = 0;
    let budgetExhausted = false;

    async function battle(
      fixture: EvalFixture, candidate: Candidate, kind: EvalBattle["kind"],
      a: EvalBattle["a"], b: EvalBattle["b"], generatorModels: EvalModel[],
      depth?: TurnDepthBucket, telemetryA?: ProseTelemetryReport, telemetryB?: ProseTelemetryReport,
    ) {
      const panel = eligibleJudges(judges, generatorModels);
      if (judgePanelKey(panel) !== calibration.panelKey) {
        throw new Error("A draft used a calibrated judge's model family. Exclude that generator family during calibration and matrix setup.");
      }
      const params: Omit<PairwiseOptions, "llm"> = {
        judges: panel, surface: fixture.surface, draftA: a.draft, draftB: b.draft,
        telemetryA, telemetryB, brief: brief(fixture), criteria: fixture.dynamicCriteria,
      };
      const id = fingerprint([CACHE_VERSION, fixture.id, candidate.track, candidate.turn, kind, a, b, params]);
      const file = path.join(cacheDir, `battle-${id}.json`);
      let cached = await cachedJson<{ value: Judgment; modelTokens: number }>(file);
      if (cached) {
        battleCacheHits++;
        budget.cost.cachedTokens += cached.modelTokens;
      } else {
        cached = await budget.forStage(cacheDir, id).run((llm) => judgePairwise({ ...params, llm }));
        await saveJson(file, cached);
      }
      const judgment = cached.value;
      battles.push({ id, fixtureId: fixture.id, surface: fixture.surface, track: candidate.track, turn: candidate.turn, depth, kind, a, b, judgment });
    }

    try {
      for (const fixture of fixtures) {
        const guides = await resolveLayeredGuides(repoRoot, config, fixture.surface);
        for (const replayTrack of ["A", "B"] as const) {
          if (!fixture.tracks.includes(replayTrack) || (track !== "both" && track !== replayTrack)) continue;
          const previous = new Map<EvalVariantId, Candidate>();
          const critiques: FixtureCritiqueTurn[] = [];
          const steps = replayTrack === "A" ? [undefined] : fixture.trackB!.critiqueTurns;
          for (const step of steps) {
            if (step) critiques.push(step);
            const turn = step?.turn ?? 0;
            const depth = step ? turnDepth(step, critiques) : undefined;
            const round: Candidate[] = [];
            for (const [index, variant] of variants.entries()) {
              const executor = executors[index];
              const previousResult = previous.get(variant);
              const previousDraft = previousResult?.markdown ?? (replayTrack === "A" ? fixture.trackA.seedDoc : fixture.trackB!.initialDraft);
              const priorHistory = previousResult?.writerSession?.map(({ timestamp: _timestamp, ...message }) => message);
              const key = fingerprint([CACHE_VERSION, fixture, replayTrack, turn, variant, executor.cacheKey, previousDraft, priorHistory, config, guides]);
              const file = path.join(cacheDir, `candidate-${key}.json`);
              let candidate = await cachedJson<Candidate>(file);
              if (candidate) {
                candidateCacheHits++;
                budget.cost.cachedTokens += candidate.modelTokens;
              }
              else {
                const scratchDir = await mkdtemp(path.join(runDir, "draft-"));
                try {
                  const globalGuides = await resolveLayeredGuides(scratchDir, { ...config, guides: undefined }, fixture.surface);
                  const guidePaths: NonNullable<ProserConfig["guides"]> = {};
                  for (const name of ["taste", "writer", "review", "surface"] as const) {
                    const content = guides[name];
                    const global = globalGuides[name];
                    const local = content === global ? null
                      : global && content?.startsWith(global + "\n\n") ? content.slice(global.length + 2)
                      : content;
                    if (!local) continue;
                    const file = `eval-${name}.md`;
                    await writeFileAtomic(path.join(scratchDir, file), local);
                    if (name === "surface") guidePaths.surfaces = { [fixture.surface]: file };
                    else guidePaths[name] = file;
                  }
                  const { value: draft, modelTokens } = await budget.forStage(cacheDir, key).run((llm) =>
                    executor.execute({
                      fixture, track: replayTrack, turn, critiques: [...critiques], previousDraft, previousResult,
                      repoRoot, scratchDir, config: { ...config, guides: guidePaths }, llm,
                    }),
                  );
                  if (!draft.markdown.trim()) throw new Error(`Empty draft for ${fixture.id} / ${variant} / ${turn}.`);
                  candidate = { ...draft, modelTokens, fixtureId: fixture.id, track: replayTrack, turn, variant,
                    ...await scanDraft(scratchDir, draft.markdown, fixture) };
                  await saveJson(file, candidate);
                } finally {
                  await rm(scratchDir, { recursive: true, force: true });
                }
              }
              previous.set(variant, candidate);
              candidates.push(candidate);
              round.push(candidate);
            }
            for (const [index, a] of round.entries()) {
              if (a.forkFresh) {
                await battle(fixture, a, "fork-fresh", { label: "fork", draft: a.forkFresh.fork },
                  { label: "fresh", draft: a.forkFresh.fresh }, a.generatorModels, depth);
              }
              for (const b of round.slice(index + 1)) {
                await battle(fixture, a, "variants", { label: a.variant, draft: a.markdown },
                  { label: b.variant, draft: b.markdown }, [...a.generatorModels, ...b.generatorModels], depth, a.telemetry, b.telemetry);
              }
            }
          }
        }
      }
    } catch (error) {
      if (!(error instanceof EvalBudgetExhausted)) throw error;
      budgetExhausted = true;
    }

    const result = {
      runDir, budgetExhausted, candidates, battles, metrics: summarize(candidates, battles),
      tokens: budget.cost, candidateCacheHits, battleCacheHits,
    };
    await saveJson(path.join(runDir, "summary.json"), result);
    const table = [
      "# Eval matrix", "", `Token budget exhausted: ${budgetExhausted ? "yes" : "no"}`,
      `Model tokens served from checkpoints: ${result.tokens.cachedTokens}`,
      `Model tokens used by new requests: ${result.tokens.uncachedTokens}`, "",
      "| Variant | Drafts | Drafts passing deterministic checks |",
      "| --- | ---: | ---: |",
      ...variants.map((variant) => {
        const drafts = candidates.filter((candidate) => candidate.variant === variant);
        return `| ${variant} | ${drafts.length} | ${drafts.filter(({ failedChecks }) => !failedChecks.length).length} |`;
      }),
      "", "| Fixture | Track | Turn | Draft A | Draft B | Margin | Words A / B |",
      "| --- | --- | ---: | --- | --- | --- | ---: |",
      ...battles.map(({ fixtureId, track, turn, a, b, judgment }) =>
        `| ${fixtureId} | ${track} | ${turn} | ${a.label} | ${b.label} | ${judgment.margin} | ${judgment.wordCounts.A} / ${judgment.wordCounts.B} |`),
      "",
    ];
    await writeFileAtomic(path.join(runDir, "summary.md"), table.join("\n"));
    return result;
  });
}
