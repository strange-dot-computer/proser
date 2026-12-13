import path from "node:path";
import type {
  DocConfig,
  FactualVerdict,
  LlmClient,
  LlmMessage,
  ProserConfig,
  ScanSnapshot,
} from "../types.js";
import { resolveRoleConfig } from "../workspace/config.js";
import { readTextIfExists } from "../workspace/fs.js";
import { loadFactCards } from "../workspace/state.js";
import { buildVerifierPrompt } from "./prompts.js";
import { executeReadOnlyRepoTool, READ_ONLY_REPO_TOOLS } from "./repo-tools.js";
import {
  findTerminalToolCall,
  SUBMIT_VERDICTS_TOOL,
  tryExtractJsonBlock,
} from "./structured-output.js";

const MAX_VERIFIER_STEPS = 8;

export async function runFactualVerifier(params: {
  repoRoot: string;
  docSlug: string;
  docConfig: DocConfig;
  config: ProserConfig;
  scan: ScanSnapshot | null;
  llm: LlmClient;
}): Promise<FactualVerdict[]> {
  const roleCfg = resolveRoleConfig(params.config, "verifier");
  const targetPath = path.resolve(params.repoRoot, params.docConfig.target);
  const docContent = await readTextIfExists(targetPath);
  if (!docContent) {
    throw new Error(`Target document not found at ${params.docConfig.target}.`);
  }

  const facts = await loadFactCards(params.repoRoot, params.docSlug);
  const deterministicVerdicts: FactualVerdict[] = [];

  if (params.scan) {
    for (const issue of params.scan.lintIssues) {
      if (issue.kind === "broken-link") {
        deterministicVerdicts.push({
          claim: issue.detail ?? issue.message,
          status: "broken-link",
          detail: issue.message,
          line: issue.line,
        });
      }
    }
  }

  const messages: LlmMessage[] = [
    {
      role: "user",
      content: [
        `=== RENDERED DOCUMENT (${params.docConfig.target}) ===`,
        docContent,
        params.scan
          ? `=== STATIC SCAN ===\n${JSON.stringify(
              {
                gitHead: params.scan.gitHead,
                packageMeta: params.scan.packageMeta,
                markdownDocs: params.scan.markdownDocs.map((d) => d.path),
                lintIssues: params.scan.lintIssues,
              },
              null,
              2,
            )}`
          : "",
        facts.length > 0
          ? `=== VERIFIED FACT CARDS ===\n${JSON.stringify(facts, null, 2)}`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    },
  ];

  const extractVerdicts = (raw: unknown): FactualVerdict[] => {
    if (Array.isArray(raw)) return raw as FactualVerdict[];
    if (raw && typeof raw === "object" && Array.isArray((raw as { verdicts?: unknown }).verdicts)) {
      return (raw as { verdicts: FactualVerdict[] }).verdicts;
    }
    return [];
  };

  const verifierTools = [...READ_ONLY_REPO_TOOLS, SUBMIT_VERDICTS_TOOL];

  for (let step = 0; step < MAX_VERIFIER_STEPS; step++) {
    const response = await params.llm.complete({
      role: "verifier",
      provider: roleCfg.provider,
      model: roleCfg.model,
      reasoning: roleCfg.reasoning,
      systemPrompt: buildVerifierPrompt(),
      messages,
      tools: verifierTools,
    });

    const submitted = findTerminalToolCall(response.toolCalls, SUBMIT_VERDICTS_TOOL.name);
    if (submitted) {
      return [...deterministicVerdicts, ...extractVerdicts(submitted.arguments)];
    }

    if (response.toolCalls.length === 0) {
      const parsed = tryExtractJsonBlock<unknown>(response.text);
      if (parsed.ok) {
        return [...deterministicVerdicts, ...extractVerdicts(parsed.value)];
      }
      messages.push(
        { role: "assistant", content: response.text },
        { role: "user", content: `Call \`${SUBMIT_VERDICTS_TOOL.name}\` with your verification results.` },
      );
      continue;
    }

    messages.push({
      role: "assistant",
      content: response.text,
      toolCalls: response.toolCalls,
    });

    for (const tc of response.toolCalls) {
      let output: string;
      let isError = false;
      try {
        output = await executeReadOnlyRepoTool(params.repoRoot, tc.name, tc.arguments);
      } catch (err: unknown) {
        output = `Error: ${err instanceof Error ? err.message : String(err)}`;
        isError = true;
      }
      messages.push({
        role: "toolResult",
        toolCallId: tc.id,
        toolName: tc.name,
        content: output,
        isError,
      });
    }
  }

  // Step budget exhausted: force a final synthesis turn using only the terminal submit tool.
  messages.push({
    role: "user",
    content: `Tool-call budget reached. Call \`${SUBMIT_VERDICTS_TOOL.name}\` now based on the evidence you already inspected.`,
  });
  const finalResponse = await params.llm.complete({
    role: "verifier",
    provider: roleCfg.provider,
    model: roleCfg.model,
    reasoning: roleCfg.reasoning,
    systemPrompt: buildVerifierPrompt(),
    messages,
    tools: [SUBMIT_VERDICTS_TOOL],
  });
  const finalSubmitted = findTerminalToolCall(finalResponse.toolCalls, SUBMIT_VERDICTS_TOOL.name);
  if (finalSubmitted) {
    return [...deterministicVerdicts, ...extractVerdicts(finalSubmitted.arguments)];
  }
  const finalParsed = tryExtractJsonBlock<unknown>(finalResponse.text);
  if (!finalParsed.ok) throw finalParsed.error;
  return [...deterministicVerdicts, ...extractVerdicts(finalParsed.value)];
}
