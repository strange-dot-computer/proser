#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AuthInteraction, AuthType } from "@earendil-works/pi-ai";
import {
  coldReadDocument,
  compileDocument,
  critiqueDocument,
  getWorkspaceStatus,
  planDocument,
  reviseDocument,
  scanDocument,
  verifyDocument,
} from "./engine/revise.js";
import { runBlindReview } from "./eval/blind-review.js";
import { consolidateCorpusAssets, loadCalibrationPairs, loadEvalFixtures } from "./eval/fixtures.js";
import { calibrateJudge } from "./eval/judge.js";
import { estimateExtractionInputTokens, extractCorpus, indexCorpus, sliceFeedbackWindows } from "./eval/miner.js";
import { createEvalBudget, EvalBudgetExhausted, runEvalMatrix } from "./eval/runner.js";
import type { RunEvalOptions } from "./eval/runner.js";
import { EVAL_VARIANTS } from "./eval/types.js";
import type { EvalModel, EvalVariantId } from "./eval/types.js";
import { PiAiClient } from "./llm/pi-ai-client.js";
import { startMcpStdioServer } from "./mcp/server.js";
import type {
  DocSurface,
  InitMode,
  LifecycleOverride,
  ResearchMode,
  WriterLifecycleMode,
} from "./types.js";
import { initWorkspace, loadConfig, resolveRoleConfig } from "./workspace/config.js";
import { withDocLock, writeFileAtomic } from "./workspace/fs.js";

function parseArgs(argv: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (key !== "json" && key !== "help" && next && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }

  return { positionals, flags };
}

function getStringFlag(
  flags: Record<string, string | boolean>,
  key: string,
): string | undefined {
  const val = flags[key];
  return typeof val === "string" ? val : undefined;
}

function resolveLifecycleFlag(
  flags: Record<string, string | boolean>,
): LifecycleOverride | undefined {
  if (flags.continue) return "continue";
  if (flags["clean-slate"]) return "clean_slate";
  if (flags.fresh) return "fresh";
  const explicit = getStringFlag(flags, "lifecycle") as LifecycleOverride | undefined;
  return explicit;
}

function printHelp(): void {
  console.log(`proser v0.2.0 - Clean-room writing harness for technical product documentation

Usage:
  proser init [doc] [--surface <surface>] [--plan <path>] [--research-mode host|local|auto] [--provider <id>] [--model <id>]
  proser status [doc]
  proser scan <doc>
  proser plan <doc> --feedback "<verbatim user text>" [--facts "<optional>"] [--research-mode host|local|auto] [--init-mode adopt|fresh] [--provider <id>] [--model <id>]
  proser compile <doc> [--continue|--fresh|--clean-slate] [--section "<H2 heading>"] [--steer "<note>"] [--facts "<background>"] [--provider <id>] [--model <id>]
  proser revise <doc> --feedback "<verbatim user text>" [--facts "<optional>"] [--continue|--fresh|--clean-slate] [--section "<H2 heading>"] [--research-mode host|local|auto] [--verify] [--cold-read] [--auto-repair] [--provider <id>] [--model <id>]
  proser verify <doc> [--provider <id>] [--model <id>]
  proser cold-read <doc> [--provider <id>] [--model <id>]
  proser critique <doc> [--provider <id>] [--model <id>]
  proser pi [doc] [--paseo] [-- <extra pi CLI flags>]
  proser auth status | login <provider> [--type oauth|api_key] | logout <provider>
  proser mcp [--cwd <repo-root>]
  proser eval mine index [--repos verdict,protorip,puddle]
  proser eval mine extract [--repos <list>] [--tier S|M|L] [--model <provider/model>] [--max-sessions N] [--max-windows N] [--max-tokens N]
  proser eval calibrate [--pairs <path>] [--judges <provider/model,...>] [--generators <provider/model,...>] [--max-tokens N]
  proser eval run [--fixtures <dir>] [--variants v0,v1,v2,v3,v4,v4_shadow_in_writer] [--track A|B|both] [--max-fixtures N] [--max-tokens N]
                  [--run-id <id>] [--judges <provider/model,...>] [--generators <provider/model,...>] [--model <provider/model>] [--adapters <module>]
  proser eval blind <run-dir> [--export-shadow <path>]

Eval defaults to V0–V2 on both tracks. Select V3 or V4 with --adapters, a local module
exporting an executors map. Use the same --judges and --generators for calibration
and matrix runs. Repeat a run with the same --run-id to reuse its checkpoints.

Global options:
  --cwd <dir>   Target repository root (defaults to current working directory)
  --json        Emit machine-readable JSON output
`);
}

async function handleAuth(
  subcommand: string | undefined,
  providerId: string | undefined,
  flags: Record<string, string | boolean>,
): Promise<void> {
  const client = new PiAiClient();
  const models = client.models;

  if (!subcommand || subcommand === "status") {
    const providers = models.getProviders();
    const configured: Array<{ provider: string; type: string; source?: string }> = [];
    for (const p of providers) {
      const check = await models.checkAuth(p.id).catch(() => undefined);
      if (check) {
        configured.push({ provider: p.id, type: check.type, source: check.source });
      }
    }
    if (flags.json) {
      console.log(JSON.stringify(configured, null, 2));
    } else if (configured.length === 0) {
      console.log(
        "No configured providers found. Run `proser auth login openai-codex` or set a provider API key env var.",
      );
    } else {
      for (const item of configured) {
        console.log(`- ${item.provider} (${item.type}${item.source ? `, ${item.source}` : ""})`);
      }
    }
    return;
  }

  if (subcommand === "login") {
    if (!providerId) {
      throw new Error("Usage: proser auth login <provider> [--type oauth|api_key]");
    }
    const provider = models.getProvider(providerId);
    if (!provider) {
      throw new Error(`Unknown provider "${providerId}".`);
    }
    const requestedType = getStringFlag(flags, "type") as AuthType | undefined;
    const authType: AuthType =
      requestedType ?? (provider.auth.oauth ? "oauth" : "api_key");

    const rl = readline.createInterface({ input, output });
    const interaction: AuthInteraction = {
      notify(event) {
        if (event.type === "auth_url") {
          console.log(`\nOpen this URL to sign in:\n${event.url}`);
          if (event.instructions) console.log(event.instructions);
        } else if (event.type === "device_code") {
          console.log(`\nEnter code ${event.userCode} at ${event.verificationUri}`);
        } else if (event.type === "info" || event.type === "progress") {
          console.log(event.message);
        }
      },
      async prompt(p) {
        if (p.type === "select") {
          p.options.forEach((opt, i) => {
            console.log(`  ${i + 1}. ${opt.label}${opt.description ? ` - ${opt.description}` : ""}`);
          });
          const ans = await rl.question(`${p.message} [1-${p.options.length}]: `);
          const idx = Math.max(0, Number(ans) - 1);
          return p.options[idx]?.id ?? p.options[0]?.id ?? "";
        }
        return (await rl.question(`${p.message}: `)).trim();
      },
    };

    try {
      await models.login(providerId, authType, interaction, { agentName: "proser" });
      console.log(`Logged in to ${providerId} (${authType}).`);
    } finally {
      rl.close();
    }
    return;
  }

  if (subcommand === "logout") {
    if (!providerId) {
      throw new Error("Usage: proser auth logout <provider>");
    }
    await models.logout(providerId);
    console.log(`Removed stored credential for ${providerId}.`);
    return;
  }

  throw new Error(`Unknown auth subcommand "${subcommand}".`);
}

async function handleEval(
  repoRoot: string,
  [command, arg, ...extra]: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const allowed = command === "mine" && arg === "index" ? ["repos"]
    : command === "mine" && arg === "extract" ? ["repos", "tier", "model", "max-sessions", "max-windows", "max-tokens"]
    : command === "calibrate" && !arg ? ["pairs", "judges", "generators", "max-tokens"]
    : command === "run" && !arg ? ["fixtures", "variants", "track", "max-fixtures", "max-tokens", "run-id", "judges", "generators", "model", "adapters"]
    : command === "blind" && arg ? ["export-shadow"]
    : undefined;
  if (!allowed || extra.length) throw new Error("Expected eval mine index, mine extract, calibrate, run, or blind <run-dir>.");
  for (const key of Object.keys(flags)) {
    if (!["cwd", "json", ...allowed].includes(key)) throw new Error(`Unknown eval option --${key}.`);
    if (key !== "json" && (typeof flags[key] !== "string" || !flags[key])) throw new Error(`--${key} requires a value.`);
  }
  const flag = (key: string) => getStringFlag(flags, key);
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
  const evalDir = resolve(".proser/evals");

  if (command === "mine") {
    const tier = flag("tier") ?? "S";
    if (tier !== "S" && tier !== "M" && tier !== "L") throw new Error("--tier must be S, M, or L.");
    const limits = { maxSessions: count("max-sessions"), maxWindows: count("max-windows"), maxTokens };
    const miningModel = flag("model");
    const override = miningModel ? model(miningModel) : {};
    const repos = flag("repos") ? list(flag("repos")!) : undefined;
    const { sessions } = await indexCorpus({ repoRoot, repos });
    const windows = await sliceFeedbackWindows(sessions);
    if (arg === "index") {
      print({
        sessionCount: sessions.length, windowCount: windows.length,
        estimatedInputTokens: windows.reduce((sum, window) => sum + estimateExtractionInputTokens(window), 0),
      });
    } else {
      const extraction = await extractCorpus({ repoRoot, windows, repos, tier, ...override, ...limits });
      const corpus = await consolidateCorpusAssets({ repoRoot });
      print({
        attemptedWindows: extraction.attemptedWindows, reservedInputTokens: extraction.reservedInputTokens,
        processedWindowCount: extraction.processedWindowIds.length, pairs: corpus.splitCounts,
        calibrationPairsPath: corpus.calibrationPairsPath, fixturePaths: corpus.fixturePaths,
      });
    }
    return;
  }

  if (command === "blind") {
    const rl = readline.createInterface({ input, output });
    try {
      const exportPath = flag("export-shadow");
      print(await runBlindReview({
        runDir: resolve(arg), columns: output.columns,
        ask: (prompt) => rl.question(prompt), show: (value) => console.log(value),
        exportShadow: exportPath ? resolve(exportPath) : undefined,
      }));
    } finally {
      rl.close();
    }
    return;
  }

  const writerModel = flag("model");
  const config = await loadConfig(repoRoot);
  if (writerModel) config.roles.writer = { ...config.roles.writer, ...model(writerModel) };
  const judgeFlag = flag("judges");
  const judges = judgeFlag ? list(judgeFlag).map(model) : [resolveRoleConfig(config, "critic")];
  const generatorFlag = flag("generators");
  const generatorModels = generatorFlag ? list(generatorFlag).map(model) : [];
  const llm = new PiAiClient();
  const calibrationPath = path.join(evalDir, "judge-calibration.json");

  if (command === "calibrate") {
    const pairs = await loadCalibrationPairs(resolve(flag("pairs") ?? ".proser/evals/corpus/calibration-pairs.json"));
    await withDocLock(repoRoot, "eval-judge-calibration", async () => {
      const budget = createEvalBudget(llm, maxTokens);
      try {
        const report = await calibrateJudge({
          pairs, judges, generatorModels, llm,
          evaluatePair: async (id, evaluate) => {
            const stage = budget.forStage(path.join(evalDir, "calibration-cache"), `holdout-v1-${id}`);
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

  const aliases = Object.fromEntries(EVAL_VARIANTS.slice(0, 5).map((id, index) => [`v${index}`, id]));
  const variantFlag = flag("variants");
  const variants = variantFlag ? list(variantFlag).map((value) => {
    const variant = Object.hasOwn(aliases, value) ? aliases[value] : value;
    if (!EVAL_VARIANTS.includes(variant as EvalVariantId)) throw new Error(`Unknown eval variant "${value}".`);
    return variant as EvalVariantId;
  }) : undefined;
  const track = flag("track") ?? "both";
  if (track !== "A" && track !== "B" && track !== "both") throw new Error("--track must be A, B, or both.");
  const maxFixtures = count("max-fixtures");
  const runId = flag("run-id");
  const fixtures = await loadEvalFixtures(resolve(flag("fixtures") ?? "evals/fixtures"));
  const rawCalibration = await readFile(calibrationPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error("Run proser eval calibrate before running the matrix.");
    throw error;
  });
  const calibration = JSON.parse(rawCalibration) as RunEvalOptions["calibration"];
  const adapterPath = flag("adapters");
  const executors = adapterPath ? (await import(pathToFileURL(resolve(adapterPath)).href)).executors as RunEvalOptions["executors"] : undefined;
  if (adapterPath && !executors) throw new Error("The eval adapter module must export an executors map.");
  const result = await runEvalMatrix({
    repoRoot, config, fixtures, judges, generatorModels, llm, calibration,
    variants, track, maxFixtures, maxTokens, runId, executors,
  });
  if (flags.json) print(result);
  else {
    console.log(await readFile(path.join(result.runDir, "summary.md"), "utf8"));
    console.log(`JSON report saved to ${path.join(result.runDir, "summary.json")}`);
  }
}

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = positionals[0];

  if (!command || command === "help" || flags.help) {
    printHelp();
    return;
  }

  const repoRoot = path.resolve(getStringFlag(flags, "cwd") ?? process.cwd());

  if (command === "eval") {
    await handleEval(repoRoot, positionals.slice(1), flags);
    return;
  }

  if (command === "mcp") {
    await startMcpStdioServer(repoRoot);
    return;
  }

  if (command === "pi") {
    const rawArgs = process.argv.slice(2);
    const sepIdx = rawArgs.indexOf("--");
    const preSepArgs = sepIdx !== -1 ? rawArgs.slice(0, sepIdx) : rawArgs;
    const { positionals: piPositionals, flags: piFlags } = parseArgs(preSepArgs);
    const extraPiArgs = sepIdx !== -1 ? rawArgs.slice(sepIdx + 1) : [];
    const targetDoc = piPositionals[1];
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const extPath = path.join(thisDir, "pi", "extension.js");
    const sessionDir = path.join(repoRoot, ".proser", "pi-sessions");
    const piArgs = [
      "--tools",
      "+grep,+find,+ls",
      "--exclude-tools",
      "edit,write",
      "--no-extensions",
      "--no-skills",
      "--no-context-files",
      "--no-mcp",
      "-e",
      extPath,
      "--session-dir",
      sessionDir,
      ...extraPiArgs,
    ];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PROSER_REPO_ROOT: repoRoot,
      ...(targetDoc ? { PROSER_DOC: targetDoc } : {}),
      ...(piFlags.paseo ? { PROSER_ENABLE_PASEO: "1" } : {}),
    };
    const child = spawn("pi", piArgs, { cwd: repoRoot, env, stdio: "inherit" });
    await new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code && code !== 0) process.exitCode = code;
        resolve();
      });
    });
    return;
  }

  if (command === "auth") {
    await handleAuth(positionals[1], positionals[2], flags);
    return;
  }

  if (command === "init") {
    const targetDoc = positionals[1];
    const surface = getStringFlag(flags, "surface") as DocSurface | undefined;
    const plan = getStringFlag(flags, "plan");
    const researchMode = getStringFlag(flags, "research-mode") as ResearchMode | undefined;
    const provider = getStringFlag(flags, "provider");
    const model = getStringFlag(flags, "model");
    const result = await initWorkspace(repoRoot, {
      targetDoc,
      surface,
      plan,
      researchMode,
      provider,
      model,
    });
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Initialized .proser/ in ${repoRoot}`);
      if (result.docSlug) {
        console.log(
          `Registered document "${result.docSlug}" -> ${result.config.docs[result.docSlug].target}`,
        );
      }
    }
    return;
  }

  if (command === "status") {
    const status = await getWorkspaceStatus(repoRoot, positionals[1]);
    console.log(JSON.stringify(status, null, 2));
    return;
  }

  if (command === "scan") {
    const doc = positionals[1];
    if (!doc) throw new Error("Usage: proser scan <doc>");
    const result = await scanDocument(repoRoot, doc);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const llm = new PiAiClient();
  const provider = getStringFlag(flags, "provider");
  const model = getStringFlag(flags, "model");
  const initMode = getStringFlag(flags, "init-mode") as InitMode | undefined;
  const researchMode = getStringFlag(flags, "research-mode") as ResearchMode | undefined;

  if (command === "plan") {
    const doc = positionals[1];
    const feedback = getStringFlag(flags, "feedback");
    if (!doc || !feedback) {
      throw new Error('Usage: proser plan <doc> --feedback "<verbatim user text>"');
    }
    const result = await planDocument({
      repoRoot,
      doc,
      rawUserFeedback: feedback,
      verifiedFacts: getStringFlag(flags, "facts"),
      initMode,
      researchMode,
      provider,
      model,
      llm,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "compile") {
    const doc = positionals[1];
    if (!doc) {
      throw new Error(
        "Usage: proser compile <doc> [--continue|--fresh|--clean-slate] [--section <H2>]",
      );
    }
    const targetSection = getStringFlag(flags, "section");
    const lifecycleFlag = resolveLifecycleFlag(flags);
    let lifecycle: WriterLifecycleMode = targetSection ? "fresh_section" : "fresh_doc";
    let anchored = true;
    if (lifecycleFlag === "continue") lifecycle = "continue";
    if (lifecycleFlag === "clean_slate") {
      lifecycle = "fresh_doc";
      anchored = false;
    }
    const mode = getStringFlag(flags, "mode") as "full" | "section" | undefined;
    const result = await compileDocument({
      repoRoot,
      doc,
      mode,
      lifecycle,
      anchored,
      targetSection,
      steerPrompt: getStringFlag(flags, "steer"),
      background: getStringFlag(flags, "facts"),
      provider,
      model,
      llm,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "revise") {
    const doc = positionals[1];
    const feedback = getStringFlag(flags, "feedback");
    if (!doc || !feedback) {
      throw new Error('Usage: proser revise <doc> --feedback "<verbatim user text>"');
    }
    const mode = getStringFlag(flags, "mode") as "full" | "section" | undefined;
    const result = await reviseDocument({
      repoRoot,
      doc,
      rawUserFeedback: feedback,
      verifiedFacts: getStringFlag(flags, "facts"),
      initMode,
      researchMode,
      lifecycleOverride: resolveLifecycleFlag(flags),
      modeOverride: mode,
      targetSectionOverride: getStringFlag(flags, "section"),
      runVerify: flags.verify ? true : undefined,
      runColdRead: flags["cold-read"] ? true : undefined,
      autoRepair: flags["auto-repair"] ? true : undefined,
      skipVerify: Boolean(flags["skip-verify"]),
      provider,
      model,
      llm,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "verify") {
    const doc = positionals[1];
    if (!doc) throw new Error("Usage: proser verify <doc>");
    const result = await verifyDocument({ repoRoot, doc, provider, model, llm });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "cold-read") {
    const doc = positionals[1];
    if (!doc) throw new Error("Usage: proser cold-read <doc>");
    const result = await coldReadDocument({ repoRoot, doc, provider, model, llm });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "critique") {
    const doc = positionals[1];
    if (!doc) throw new Error("Usage: proser critique <doc>");
    const result = await critiqueDocument({ repoRoot, doc, provider, model, llm });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  throw new Error(`Unknown command "${command}". Run \`proser --help\` for usage.`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
