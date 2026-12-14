import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PiAiClient } from "../llm/pi-ai-client.js";
import type { LlmClient, ProserConfig } from "../types.js";
import { loadConfig, resolveRoleConfig } from "../workspace/config.js";
import { getProserStateDir, withDocLock, writeFileAtomic } from "../workspace/fs.js";
import { builtinEvalRoles, DEFAULT_EVAL_VARIANTS } from "./adapters.js";
import type { EvalRuntime } from "./adapters.js";
import { parseReaderModeFlags } from "../tui/reader-mode.js";
import { runBlindReview } from "./blind-review.js";
import { consolidateCorpusAssets, loadCalibrationPairs, loadEvalFixtures } from "./fixtures.js";
import { calibrateJudge } from "./judge.js";
import { assertMiningProvider, estimateExtractionInputTokens, extractCorpus, indexCorpus, sliceFeedbackWindows } from "./miner.js";
import { createEvalBudget, EvalBudgetExhausted, runEvalMatrix } from "./runner.js";
import type { RunEvalOptions } from "./runner.js";
import { EVAL_VARIANTS } from "./types.js";
import type { EvalModel, EvalVariantId } from "./types.js";

export const PI_EVAL_FLAG = "proser-eval-request";

interface PiEvalRequest {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export interface PiEvalRuntime {
  llm: LlmClient;
  cacheKey: string;
  forConfig(config: ProserConfig): EvalRuntime;
}

async function launchPiEval(repoRoot: string, request: PiEvalRequest): Promise<void> {
  const extension = fileURLToPath(new URL("../pi/eval-extension.js", import.meta.url));
  const child = spawn("pi", [
    "-p", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files", "--no-mcp",
    "-e", extension, "--" + PI_EVAL_FLAG, JSON.stringify(request),
  ], { cwd: repoRoot, stdio: ["ignore", "inherit", "inherit"] });
  const code = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (status, signal) => {
      if (signal) reject(new Error("Pi eval terminated by " + signal + "."));
      else resolve(status ?? 1);
    });
  });
  if (code !== 0) process.exitCode = code;
}

export async function handleEval(
  repoRoot: string,
  positionals: string[],
  flags: Record<string, string | boolean>,
  pi?: PiEvalRuntime,
): Promise<void> {
  const [command, arg, ...extra] = positionals;
  const allowed = command === "mine" && arg === "index" ? ["repos"]
    : command === "mine" && arg === "extract" ? ["repos", "holdout-repos", "tier", "model", "max-sessions", "max-windows", "max-tokens"]
    : command === "calibrate" && !arg ? ["pairs", "judges", "generators", "max-tokens", "via-pi"]
    : command === "run" && !arg ? ["fixtures", "variants", "track", "max-fixtures", "max-tokens", "run-id", "judges", "generators", "model", "adapters", "via-pi", "allow-uncalibrated", "judge-rubric"]
    : command === "blind" && arg ? ["export-shadow", "flow", "viewport"]
    : undefined;
  if (!allowed || extra.length) throw new Error("Expected eval mine index, mine extract, calibrate, run, or blind <run-dir>.");
  for (const key of Object.keys(flags)) {
    if (!["cwd", "json", ...allowed].includes(key)) throw new Error(`Unknown eval option --${key}.`);
    if ((key === "via-pi" || key === "allow-uncalibrated") && flags[key] !== true) throw new Error(`--${key} takes no value.`);
    if (!["json", "via-pi", "allow-uncalibrated", "flow", "viewport"].includes(key) && (typeof flags[key] !== "string" || !flags[key])) throw new Error(`--${key} requires a value.`);
  }
  const flag = (key: string) => {
    const value = flags[key];
    return typeof value === "string" ? value : undefined;
  };
  function count(key: string) {
    const value = flag(key);
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new Error(`--${key} must be a nonnegative safe integer.`);
    }
    return Number(value);
  }
  const list = (value: string) => value.split(",").map((item) => item.trim());
  function model(value: string): EvalModel {
    const separator = value.indexOf("/");
    if (separator <= 0 || separator === value.length - 1) throw new Error(`Expected provider/model, got "${value}".`);
    return { provider: value.slice(0, separator), model: value.slice(separator + 1) };
  }
  const resolve = (value: string) => path.resolve(repoRoot, value);
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
  const maxTokens = count("max-tokens");
  const evalDir = path.join(getProserStateDir(repoRoot), "evals");

  if (command === "mine") {
    const tier = flag("tier") ?? "S";
    if (tier !== "S" && tier !== "M" && tier !== "L") throw new Error("--tier must be S, M, or L.");
    const limits = { maxSessions: count("max-sessions"), maxWindows: count("max-windows"), maxTokens };
    const miningModel = flag("model");
    const override: Partial<EvalModel> = miningModel ? model(miningModel) : {};
    assertMiningProvider(override.provider);
    const reposFlag = flag("repos");
    const holdoutFlag = flag("holdout-repos");
    const repos = reposFlag === undefined ? undefined : list(reposFlag);
    const holdoutRepos = holdoutFlag === undefined ? undefined : list(holdoutFlag);
    if (holdoutRepos?.includes("")) throw new Error("--holdout-repos requires nonempty repository names.");
    const { sessions } = await indexCorpus({ repoRoot, repos });
    const windows = await sliceFeedbackWindows(sessions);
    if (arg === "index") {
      print({
        sessionCount: sessions.length, windowCount: windows.length,
        estimatedInputTokens: windows.reduce((sum, window) => sum + estimateExtractionInputTokens(window), 0),
      });
    } else {
      const extraction = await extractCorpus({ repoRoot, windows, repos, tier, ...override, ...limits });
      const corpus = await consolidateCorpusAssets({ repoRoot, holdoutRepos });
      print({
        attemptedWindows: extraction.attemptedWindows, skippedInvalidWindows: extraction.skippedInvalidWindows,
        reservedInputTokens: extraction.reservedInputTokens,
        processedWindowCount: extraction.processedWindowIds.length, pairs: corpus.splitCounts,
        calibrationPairsPath: corpus.calibrationPairsPath, fixturePaths: corpus.fixturePaths,
      });
    }
    return;
  }

  if (command === "blind") {
    const mode = parseReaderModeFlags(flags);
    const exportPath = flag("export-shadow");
    const exportShadow = exportPath ? resolve(exportPath) : undefined;
    if (input.isTTY && output.isTTY && !pi) {
      const { runInteractiveEvalBlind } = await import("../tui/eval-blind.js");
      print(await runInteractiveEvalBlind(resolve(arg), exportShadow, mode));
      return;
    }
    const rl = readline.createInterface({ input, output });
    try {
      print(await runBlindReview({
        runDir: resolve(arg), columns: output.columns,
        ask: (prompt) => rl.question(prompt), show: (value) => console.log(value),
        exportShadow,
      }));
    } finally {
      rl.close();
    }
    return;
  }

  const writerModel = flag("model");
  const config = await loadConfig(repoRoot);
  if (writerModel) {
    const parsedModel = model(writerModel);
    config.defaults = { ...config.defaults, ...parsedModel };
    config.roles.writer = { ...config.roles.writer, ...parsedModel };
  }
  const judgeFlag = flag("judges");
  const judges = judgeFlag ? list(judgeFlag).map(model) : [resolveRoleConfig(config, "critic")];
  const generatorFlag = flag("generators");
  const generatorModels = generatorFlag ? list(generatorFlag).map(model) : [];

  const aliases = Object.fromEntries(EVAL_VARIANTS.slice(0, 5).map((id, index) => [`v${index}`, id]));
  const variantFlag = flag("variants");
  const variants = variantFlag ? list(variantFlag).map((value) => {
    const variant = Object.hasOwn(aliases, value) ? aliases[value] : value;
    if (!EVAL_VARIANTS.includes(variant as EvalVariantId)) throw new Error(`Unknown eval variant "${value}".`);
    return variant as EvalVariantId;
  }) : undefined;
  const track = flag("track") ?? "both";
  if (track !== "A" && track !== "B" && track !== "both") throw new Error("--track must be A, B, or both.");
  const adapterPath = flag("adapters");
  const executors = adapterPath ? (await import(pathToFileURL(resolve(adapterPath)).href)).executors as RunEvalOptions["executors"] : undefined;
  if (adapterPath && !executors) throw new Error("The eval adapter module must export an executors map.");
  const explicitProviders = (command === "calibrate" ? judges : [...judges, ...generatorModels]).map(({ provider }) => provider);
  const roles = command === "run" ? new Set((variants ?? DEFAULT_EVAL_VARIANTS).flatMap((variant) =>
    executors?.[variant] ? [] : builtinEvalRoles(variant, track))) : new Set<never>();
  const configProviders = [...roles].map((role) => resolveRoleConfig(config, role).provider);
  const usesClassifier = roles.has("planner") && config.intentGuard?.provider && config.intentGuard.model;
  const standalone = pi ? undefined : new PiAiClient();
  if (standalone && (flags["via-pi"] || usesClassifier || [...explicitProviders, ...configProviders].some(
    (provider) => !standalone.models.getProvider(provider),
  ))) {
    await launchPiEval(repoRoot, { positionals, flags });
    return;
  }
  const llm = pi?.llm ?? standalone!;
  const calibrationPath = path.join(evalDir, "judge-calibration.json");

  if (command === "calibrate") {
    const pairs = await loadCalibrationPairs(resolve(flag("pairs") ?? path.join(evalDir, "corpus", "calibration-pairs.json")));
    await withDocLock(repoRoot, "eval-judge-calibration", async () => {
      const budget = createEvalBudget(llm, maxTokens);
      try {
        const report = await calibrateJudge({
          pairs, judges, generatorModels, llm,
          evaluatePair: async (id, evaluate) => {
            const stage = budget.forStage(path.join(evalDir, "calibration-cache"), `holdout-v1-${pi?.cacheKey ?? "standalone"}-${id}`);
            return (await stage.run(evaluate)).value;
          },
        });
        await writeFileAtomic(calibrationPath, JSON.stringify(report, null, 2) + "\n");
        print(report);
        if (!report.passed) process.exitCode = 1;
      } catch (error) {
        if (!(error instanceof EvalBudgetExhausted)) throw error;
        print({ budgetExhausted: true, tokens: budget.cost });
        process.exitCode = 1;
      }
    });
    return;
  }

  const maxFixtures = count("max-fixtures");
  const runId = flag("run-id");
  const fixtures = await loadEvalFixtures(resolve(flag("fixtures") ?? "evals/fixtures"));
  const allowUncalibrated = flags["allow-uncalibrated"] === true;
  const rawCalibration = await readFile(calibrationPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      if (allowUncalibrated) return undefined;
      throw new Error("Run proser eval calibrate before running the matrix.");
    }
    throw error;
  });
  const calibration = rawCalibration ? JSON.parse(rawCalibration) as RunEvalOptions["calibration"] : undefined;
  const judgeRubricPath = flag("judge-rubric");
  const judgeRubric = judgeRubricPath ? await readFile(resolve(judgeRubricPath), "utf8") : undefined;
  const result = await runEvalMatrix({
    repoRoot, config, fixtures, judges, generatorModels, llm, calibration, allowUncalibrated, judgeRubric,
    variants, track, maxFixtures, maxTokens, runId, executors, runtime: pi?.forConfig(config),
  });
  if (flags.json) print(result);
  else {
    console.log(await readFile(path.join(result.runDir, "summary.md"), "utf8"));
    console.log(`JSON report saved to ${path.join(result.runDir, "summary.json")}`);
  }
}
