#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";
import type { AuthInteraction, AuthType } from "@earendil-works/pi-ai";
import {
  coldReadDocument,
  compileDocument,
  critiqueDocument,
  lintDocument,
  getWorkspaceStatus,
  planDocument,
  reviseDocument,
  scanDocument,
  verifyDocument,
} from "./engine/revise.js";
import { formatGuideDoctorReport, runGuideDoctor } from "./roles/guide-doctor.js";
import { reviewAndFixDocument } from "./roles/review-and-fix.js";
import { bootstrapWorkspace } from "./roles/bootstrap.js";
import { parseReaderModeFlags } from "./tui/reader-mode.js";
import { PiAiClient } from "./llm/pi-ai-client.js";
import { startMcpStdioServer } from "./mcp/server.js";
import type {
  DocSurface,
  InitMode,
  LifecycleOverride,
  ResearchMode,
  WriterLifecycleMode,
} from "./types.js";
import { ensureProserStateDir } from "./workspace/fs.js";
import { applyModelOverride, initWorkspace, loadConfig, resolveDocEntry } from "./workspace/config.js";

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
        if (key !== "fix" && key !== "llm" && key !== "json" && key !== "help" && key !== "via-pi" && key !== "flow" && key !== "viewport" && next && !next.startsWith("--")) {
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
  proser init --discover [--dry-run] [--overwrite] [--provider <id>] [--model <id>]
  proser bootstrap [--dry-run] [--overwrite] [--provider <id>] [--model <id>]
  proser init [doc] [--surface <surface>] [--plan <path>] [--research-mode host|local|auto] [--provider <id>] [--model <id>]
  proser compare [path] [--flow|--viewport]
  proser doctor [--llm] [--provider <id>] [--model <id>] [--json]
  proser status [doc]
  proser scan <doc>
  proser lint <doc> [--fix] [--provider <id>] [--model <id>]
  proser plan <doc> --feedback "<verbatim user text>" [--facts "<optional>"] [--research-mode host|local|auto] [--init-mode adopt|fresh] [--provider <id>] [--model <id>]
  proser compile <doc> [--continue|--fresh|--clean-slate] [--section "<H2 heading>"] [--steer "<note>"] [--facts "<background>"] [--provider <id>] [--model <id>]
  proser revise <doc> --feedback "<verbatim user text>" [--facts "<optional>"] [--continue|--fresh|--clean-slate] [--section "<H2 heading>"] [--research-mode host|local|auto] [--verify] [--cold-read] [--auto-repair] [--provider <id>] [--model <id>]
  proser verify <doc> [--provider <id>] [--model <id>]
  proser cold-read <doc> [--provider <id>] [--model <id>]
  proser critique <doc> [--provider <id>] [--model <id>]
  proser pi [doc] [--paseo] [-- <extra pi CLI flags>]
  proser auth status | login <provider> [--type oauth|api_key] | logout <provider>
  proser mcp [--cwd <repo-root>]

Doctor checks repository guides locally by default. Add --llm for an editorial
audit and proposed changes for approval.

For proser pi, --paseo selects Paseo for both coding and exploration.

Compare opens a 1:1 blind review and annotation workspace (saving verdicts
and feedback without modifying target files) for a run directory, doc-slug
directory, or repo/worktree root (defaulting to the latest run). Pass --flow
for native scrollback (auto on narrow terminals) or --viewport for the split-pane TUI.

Use ~/.proser/ for global configuration, guides, and credentials. Proser also
loads $XDG_CONFIG_HOME/proser (default ~/.config/proser/).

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
        "No configured providers found. Run `proser auth login <provider>` or set a provider API key env var.",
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

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = positionals[0];

  if (!command || command === "help" || flags.help) {
    printHelp();
    return;
  }

  const repoRoot = path.resolve(getStringFlag(flags, "cwd") ?? process.cwd());

  if (command === "compare") {
    if (positionals.length > 2) throw new Error("Usage: proser compare [path] [--flow|--viewport]");
    if (!input.isTTY || !output.isTTY) {
      throw new Error("proser compare requires an interactive terminal.");
    }
    const { runCompare } = await import("./tui/compare.js");
    await runCompare(repoRoot, positionals[1], parseReaderModeFlags(flags));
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
    const extPath = path.join(thisDir, "pi", "native-extension.js");
    const sessionDir = path.join(await ensureProserStateDir(repoRoot), "pi-sessions");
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

  if (command === "doctor") {
    const llmFlag = flags.llm;
    if (typeof llmFlag === "string" && llmFlag !== "true" && llmFlag !== "false") {
      throw new Error("Usage: proser doctor [--llm[=true|false]] [--provider <id>] [--model <id>] [--json]");
    }
    const includeLlmAudit = llmFlag === true || llmFlag === "true";
    const provider = getStringFlag(flags, "provider");
    const model = getStringFlag(flags, "model");
    if (flags.provider !== undefined && !provider?.trim()) throw new Error("--provider requires a provider ID.");
    if (flags.model !== undefined && !model?.trim()) throw new Error("--model requires a model ID.");
    const config = await loadConfig(repoRoot);
    if (provider || model) {
      config.roles.tasteObserver = {
        ...config.roles.tasteObserver,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
      };
    }
    const result = await runGuideDoctor({
      repoRoot, config, includeLlmAudit, llm: includeLlmAudit ? new PiAiClient() : undefined,
    });
    console.log(flags.json ? JSON.stringify(result, null, 2) : formatGuideDoctorReport(result));
    return;
  }

  if (command === "auth") {
    await handleAuth(positionals[1], positionals[2], flags);
    return;
  }

  if (command === "bootstrap" || (command === "init" && flags.discover === true)) {
    const config = await loadConfig(repoRoot);
    const provider = getStringFlag(flags, "provider");
    const model = getStringFlag(flags, "model");
    if (provider) config.defaults.provider = provider;
    if (model) config.defaults.model = model;
    const result = await bootstrapWorkspace({
      repoRoot, config, llm: new PiAiClient(),
      overwrite: flags.overwrite === true, dryRun: flags["dry-run"] === true,
    });
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`${result.dryRun ? "Preview" : "Workspace setup complete"}. ${Object.keys(result.docs).length} configured documents.`);
      if (result.files.length) console.log(result.files.join("\n"));
    }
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

  if (command === "lint") {
    const doc = positionals[1];
    if (!doc) throw new Error("Usage: proser lint <doc>");
    if (flags.fix) {
      const config = applyModelOverride(await loadConfig(repoRoot), { provider, model });
      const { slug, entry } = resolveDocEntry(config, doc);
      console.log(JSON.stringify(await reviewAndFixDocument({ repoRoot, slug, docConfig: entry, config, llm }), null, 2));
    } else {
      console.log(JSON.stringify(await lintDocument({ repoRoot, doc, provider, model, llm }), null, 2));
    }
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
