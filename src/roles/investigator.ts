import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  FactCard,
  LlmClient,
  ProserConfig,
  ProserPaseoConfig,
  ScanSnapshot,
} from "../types.js";
import { upsertFactCard } from "../workspace/state.js";
import { extractJsonBlock } from "./prompts.js";
import { runCodeResearcher } from "./researcher.js";

const execFileAsync = promisify(execFile);

export type CommandExecutor = (
  command: string,
  args: string[],
  options: { cwd: string },
) => Promise<{ stdout: string; stderr: string }>;

const defaultExec: CommandExecutor = async (command, args, options) => {
  const res = await execFileAsync(command, args, {
    cwd: options.cwd,
    maxBuffer: 10 * 1024 * 1024,
  });
  return {
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
};

const FACT_CARD_OUTPUT_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    id: { type: "string" },
    question: { type: "string" },
    answer: { type: "string" },
    userFacingSnippet: { type: "string" },
    provenance: { type: "array", items: { type: "string" } },
  },
  required: ["id", "question", "answer", "provenance"],
});

export type PaseoDelegationAccess = "read_only" | "write";

function buildReadOnlyInvestigationPrompt(question: string): string {
  return [
    "You are performing a READ-ONLY codebase investigation for Proser (a documentation writing harness).",
    "DO NOT edit, create, or delete any repository files, and do not run mutating git commands.",
    "Inspect the codebase to answer the factual question below with observable public behavior, exact flags/env vars/defaults, and minimal runnable snippets if relevant.",
    "Strip internal implementation or compiler jargon unless explicitly asked.",
    "",
    `Question: ${question}`,
    "",
    "Respond ONLY with a valid JSON object matching:",
    '{"id":"kebab-case-id","question":"<question>","answer":"<concise user-facing answer>","userFacingSnippet":"<optional minimal snippet>","provenance":["relative/path.ts"]}',
  ].join("\n");
}

function buildWriteDelegationPrompt(task: string): string {
  return [
    "You are executing an explicit user-requested coding, git, or workspace task delegated from Proser (an interactive writing harness).",
    "Complete ONLY the requested task cleanly (such as git commits, branches, PR creation, running builds/tests, or targeted code fixes).",
    "Do not rewrite documentation prose unless the task explicitly asks you to.",
    "",
    `Task: ${task}`,
    "",
    "Return a concise factual summary of what you did, files touched, verification results, and any commit hashes or PR links.",
  ].join("\n");
}

function makeSlugId(question: string): string {
  return (
    question
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "fact"
  );
}

function parseFactCardFromText(
  rawText: string,
  question: string,
  commitSha: string | null,
): FactCard {
  const trimmed = rawText.trim();

  // Paseo --json may wrap the final message inside an envelope object (e.g. { output, result, response, message }).
  const candidates: string[] = [trimmed];
  try {
    const outer = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof outer.answer === "string" && typeof outer.id === "string") {
      return {
        id: outer.id,
        question: typeof outer.question === "string" ? outer.question : question,
        answer: outer.answer,
        ...(typeof outer.userFacingSnippet === "string" && outer.userFacingSnippet
          ? { userFacingSnippet: outer.userFacingSnippet }
          : {}),
        provenance: Array.isArray(outer.provenance)
          ? outer.provenance.map(String)
          : [],
        commitSha,
        updatedAt: new Date().toISOString(),
      };
    }
    for (const key of ["output", "result", "response", "text", "lastMessage", "message"]) {
      const val = outer[key];
      if (typeof val === "string" && val.trim()) {
        candidates.unshift(val.trim());
      } else if (val && typeof val === "object") {
        const obj = val as Record<string, unknown>;
        if (typeof obj.answer === "string") {
          candidates.unshift(JSON.stringify(obj));
        } else if (typeof obj.content === "string") {
          candidates.unshift(obj.content);
        }
      }
    }
  } catch {
    // Plain text or markdown-fenced JSON
  }

  for (const candidate of candidates) {
    try {
      const parsed = extractJsonBlock<{
        id?: string;
        question?: string;
        answer?: string;
        userFacingSnippet?: string;
        provenance?: string[];
      }>(candidate);
      if (parsed && typeof parsed.answer === "string" && parsed.answer.trim()) {
        return {
          id: parsed.id?.trim() || makeSlugId(question),
          question: parsed.question?.trim() || question,
          answer: parsed.answer.trim(),
          ...(parsed.userFacingSnippet?.trim()
            ? { userFacingSnippet: parsed.userFacingSnippet.trim() }
            : {}),
          provenance: Array.isArray(parsed.provenance)
            ? parsed.provenance.map(String)
            : [],
          commitSha,
          updatedAt: new Date().toISOString(),
        };
      }
    } catch {
      // Try next candidate
    }
  }

  return {
    id: makeSlugId(question),
    question,
    answer: candidates[0] || "(no response from coding agent investigator)",
    provenance: [],
    commitSha,
    updatedAt: new Date().toISOString(),
  };
}

export async function runPaseoDelegation(params: {
  repoRoot: string;
  question: string;
  access?: PaseoDelegationAccess;
  title?: string;
  paseoConfig?: ProserPaseoConfig;
  structuredFactCard?: boolean;
  commitSha?: string | null;
  exec?: CommandExecutor;
}): Promise<{ rawOutput: string; factCard: FactCard; access: PaseoDelegationAccess }> {
  const exec = params.exec ?? defaultExec;
  const cfg = params.paseoConfig ?? {};
  const access: PaseoDelegationAccess = params.access ?? "read_only";
  const structured =
    params.structuredFactCard !== undefined
      ? params.structuredFactCard
      : access === "read_only";

  const prompt =
    access === "write"
      ? buildWriteDelegationPrompt(params.question)
      : structured
        ? buildReadOnlyInvestigationPrompt(params.question)
        : [
            "You are performing a READ-ONLY codebase investigation or verification for Proser.",
            "DO NOT modify any files or run mutating git commands.",
            "",
            params.question,
          ].join("\n");

  const defaultTitle =
    access === "write" ? "Proser delegated coding task" : "Proser read-only investigation";

  const args: string[] = [
    "run",
    "--cwd",
    params.repoRoot,
    "--title",
    params.title ?? defaultTitle,
    "--json",
  ];

  if (cfg.provider) args.push("--provider", cfg.provider);
  if (cfg.model) args.push("--model", cfg.model);
  if (cfg.thinking) args.push("--thinking", cfg.thinking);
  if (cfg.mode) args.push("--mode", cfg.mode);
  if (cfg.workspace) args.push("--workspace", cfg.workspace);
  if (cfg.host) args.push("--host", cfg.host);
  if (cfg.waitTimeout) args.push("--wait-timeout", cfg.waitTimeout);
  if (structured) {
    args.push("--output-schema", FACT_CARD_OUTPUT_SCHEMA);
  }
  args.push(prompt);

  const { stdout } = await exec("paseo", args, { cwd: params.repoRoot });
  const factCard = parseFactCardFromText(stdout, params.question, params.commitSha ?? null);
  return { rawOutput: stdout.trim(), factCard, access };
}

export async function runInvestigator(params: {
  repoRoot: string;
  docSlug: string;
  question: string;
  config: ProserConfig;
  scan: ScanSnapshot | null;
  llm?: LlmClient;
  exec?: CommandExecutor;
}): Promise<FactCard> {
  const invType = params.config.investigator?.type ?? "pi-ai";
  const commitSha = params.scan?.gitHead ?? null;

  if (invType === "paseo") {
    const mergedPaseo: ProserPaseoConfig = {
      ...(params.config.paseo ?? {}),
      ...(params.config.investigator?.paseo ?? {}),
    };
    const { factCard } = await runPaseoDelegation({
      repoRoot: params.repoRoot,
      question: params.question,
      paseoConfig: mergedPaseo,
      structuredFactCard: true,
      commitSha,
      exec: params.exec,
    });
    await upsertFactCard(params.repoRoot, params.docSlug, factCard);
    return factCard;
  }

  if (invType === "command") {
    const cmdTemplate = params.config.investigator?.command;
    if (!cmdTemplate || cmdTemplate.length === 0) {
      throw new Error(
        'investigator.type is "command" but investigator.command is empty in .proser/config.json.',
      );
    }
    const exec = params.exec ?? defaultExec;
    const prompt = buildReadOnlyInvestigationPrompt(params.question);
    const [bin, ...rawArgs] = cmdTemplate;
    let substituted = false;
    const args = rawArgs.map((arg) => {
      if (arg.includes("{prompt}") || arg.includes("{question}")) {
        substituted = true;
        return arg
          .replace(/\{prompt\}/g, prompt)
          .replace(/\{question\}/g, params.question);
      }
      return arg;
    });
    if (!substituted) {
      args.push(prompt);
    }
    const { stdout } = await exec(bin, args, { cwd: params.repoRoot });
    const factCard = parseFactCardFromText(stdout, params.question, commitSha);
    await upsertFactCard(params.repoRoot, params.docSlug, factCard);
    return factCard;
  }

  if (!params.llm) {
    throw new Error('investigator.type "pi-ai" requires an LlmClient instance.');
  }

  return runCodeResearcher({
    repoRoot: params.repoRoot,
    docSlug: params.docSlug,
    question: params.question,
    config: params.config,
    scan: params.scan,
    llm: params.llm,
  });
}
