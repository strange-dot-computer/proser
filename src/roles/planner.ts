import path from "node:path";
import { lintPlan } from "../plan/linter.js";
import type {
  CompileDirective,
  DocConfig,
  LlmClient,
  LlmMessage,
  LlmToolDefinition,
  ProserConfig,
  ResearchMode,
  ScanSnapshot,
} from "../types.js";
import {
  resolveLayeredGuides,
  resolvePlanLintOptions,
  resolveRoleConfig,
} from "../workspace/config.js";
import { readTextIfExists, writeFileAtomic } from "../workspace/fs.js";
import { appendSessionMessages, loadSessionMessages } from "../workspace/session.js";
import { loadFactCards, loadVerdicts } from "../workspace/state.js";
import { runInvestigator } from "./investigator.js";
import { buildPlannerPrompt } from "./prompts.js";
import {
  findTerminalToolCall,
  SUBMIT_COMPILE_DIRECTIVE_TOOL,
  tryExtractJsonBlock,
} from "./structured-output.js";

const MAX_PLANNER_STEPS = 12;

function buildPlannerTools(researchMode: ResearchMode): LlmToolDefinition[] {
  const tools: LlmToolDefinition[] = [
    {
      name: "read_plan",
      description: "Read the optional editorial brief/plan file if one exists.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "write_plan",
      description:
        "Atomically write or update the optional editorial brief/plan file. Rejects negative-constraint feedback graveyards.",
      parameters: {
        type: "object",
        properties: {
          content: { type: "string", description: "Complete updated markdown content of the brief/plan." },
        },
        required: ["content"],
      },
    },
    {
      name: "read_doc",
      description: "Read-only view of the current target markdown document.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "read_peer_doc",
      description: "Read-only view of another markdown documentation file in the repository.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Repo-relative path to a markdown file (e.g. docs/getting-started.md)." },
        },
        required: ["path"],
      },
    },
    {
      name: "read_facts",
      description: "Read verified fact cards and static scan metadata for this document.",
      parameters: { type: "object", properties: {} },
    },
    {
      name: "read_verdicts",
      description: "Read the latest post-write review verdicts (Cold-Reader and Factual Verifier).",
      parameters: { type: "object", properties: {} },
    },
  ];

  if (researchMode !== "host") {
    tools.push({
      name: "research_code",
      description:
        "Ask the isolated read-only Code Researcher a targeted factual question about the repository.",
      parameters: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "Targeted factual question to verify against source code.",
          },
        },
        required: ["question"],
      },
    });
  }

  tools.push(SUBMIT_COMPILE_DIRECTIVE_TOOL);
  return tools;
}

function resolveContainedMarkdownPath(repoRoot: string, relPath: string): string {
  const resolvedRoot = path.resolve(repoRoot);
  const resolved = path.resolve(resolvedRoot, relPath);
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Path "${relPath}" escapes repository root.`);
  }
  return resolved;
}

export async function runEditorialPlanner(params: {
  repoRoot: string;
  docSlug: string;
  docConfig: DocConfig;
  config: ProserConfig;
  researchMode: ResearchMode;
  scan: ScanSnapshot | null;
  userPrompt: string;
  llm: LlmClient;
}): Promise<{ directive: CompileDirective; planBefore: string; planAfter: string }> {
  const roleCfg = resolveRoleConfig(params.config, "planner");
  const planRelPath = params.docConfig.plan ?? `.proser/plans/${params.docSlug}.plan.md`;
  const planPath = path.resolve(params.repoRoot, planRelPath);
  const targetPath = path.resolve(params.repoRoot, params.docConfig.target);
  const guides = await resolveLayeredGuides(
    params.repoRoot,
    params.config,
    params.docConfig.surface,
  );
  const lintOptions = resolvePlanLintOptions(params.config, params.docConfig.surface);
  const tools = buildPlannerTools(params.researchMode);

  const planBefore = (await readTextIfExists(planPath)) ?? "";
  const { messages: priorMessages, leafId } = await loadSessionMessages(
    params.repoRoot,
    params.docSlug,
  );

  const turnMessages: LlmMessage[] = [
    {
      role: "user",
      content: params.userPrompt,
      timestamp: Date.now(),
    },
  ];

  const allMessages: LlmMessage[] = [...priorMessages, ...turnMessages];

  for (let step = 0; step < MAX_PLANNER_STEPS; step++) {
    const response = await params.llm.complete({
      role: "planner",
      provider: roleCfg.provider,
      model: roleCfg.model,
      reasoning: roleCfg.reasoning,
      systemPrompt: buildPlannerPrompt(params.docConfig.surface, {
        tasteGuide: guides.taste,
        planGuide: guides.plan,
        editorialGuide: guides.editorial,
        researchMode: params.researchMode,
      }),
      messages: allMessages,
      tools,
    });

    if (response.toolCalls.length === 0) {
      const parsed = tryExtractJsonBlock<CompileDirective>(response.text);
      if (parsed.ok) {
        const assistantMsg: LlmMessage = {
          role: "assistant",
          content: response.text,
          timestamp: Date.now(),
        };
        turnMessages.push(assistantMsg);
        await appendSessionMessages(params.repoRoot, params.docSlug, turnMessages, leafId);

        const planAfter = (await readTextIfExists(planPath)) ?? "";
        return { directive: parsed.value, planBefore, planAfter };
      }

      const assistantMsg: LlmMessage = {
        role: "assistant",
        content: response.text,
        timestamp: Date.now(),
      };
      const nudgeMsg: LlmMessage = {
        role: "user",
        content: `Call \`${SUBMIT_COMPILE_DIRECTIVE_TOOL.name}\` with your editorial decision.`,
        timestamp: Date.now(),
      };
      allMessages.push(assistantMsg, nudgeMsg);
      turnMessages.push(assistantMsg, nudgeMsg);
      continue;
    }

    const assistantMsg: LlmMessage = {
      role: "assistant",
      content: response.text,
      toolCalls: response.toolCalls,
      timestamp: Date.now(),
    };
    allMessages.push(assistantMsg);
    turnMessages.push(assistantMsg);

    const submitted = findTerminalToolCall(response.toolCalls, SUBMIT_COMPILE_DIRECTIVE_TOOL.name);

    for (const tc of response.toolCalls) {
      let output: string;
      let isError = false;

      try {
        if (tc.name === SUBMIT_COMPILE_DIRECTIVE_TOOL.name) {
          output = "Compile directive accepted.";
        } else if (tc.name === "read_plan") {
          output = (await readTextIfExists(planPath)) ?? "(no plan file written yet)";
        } else if (tc.name === "write_plan") {
          const content = String(tc.arguments.content ?? "");
          const lint = lintPlan(content, lintOptions);
          if (!lint.valid) {
            isError = true;
            output = [
              "Plan rejected by deterministic hygiene linter. Fix these errors and call write_plan again:",
              ...lint.errors.map(
                (e) => `- [${e.code}]${e.line ? ` line ${e.line}:` : ""} ${e.message}`,
              ),
            ].join("\n");
          } else {
            await writeFileAtomic(planPath, `${content.trimEnd()}\n`);
            const warnings =
              lint.warnings.length > 0
                ? `\nWarnings:\n${lint.warnings.map((w) => `- ${w.message}`).join("\n")}`
                : "";
            output = `Plan written to ${planRelPath}.${warnings}`;
          }
        } else if (tc.name === "read_doc") {
          output = (await readTextIfExists(targetPath)) ?? "(target document does not exist yet)";
        } else if (tc.name === "read_peer_doc") {
          const peerRel = String(tc.arguments.path ?? "").trim();
          if (!peerRel) {
            throw new Error("read_peer_doc requires a non-empty path.");
          }
          const resolvedPeer = resolveContainedMarkdownPath(params.repoRoot, peerRel);
          output = (await readTextIfExists(resolvedPeer)) ?? `(peer doc not found: ${peerRel})`;
        } else if (tc.name === "read_facts") {
          const facts = await loadFactCards(params.repoRoot, params.docSlug);
          output = JSON.stringify({ scan: params.scan, facts }, null, 2);
        } else if (tc.name === "read_verdicts") {
          const verdicts = await loadVerdicts(params.repoRoot, params.docSlug);
          output = verdicts ? JSON.stringify(verdicts, null, 2) : "(no verdicts yet)";
        } else if (tc.name === "research_code" && params.researchMode !== "host") {
          const question = String(tc.arguments.question ?? "").trim();
          if (!question) {
            throw new Error("research_code requires a non-empty question.");
          }
          const card = await runInvestigator({
            repoRoot: params.repoRoot,
            docSlug: params.docSlug,
            question,
            config: params.config,
            scan: params.scan,
            llm: params.llm,
          });
          output = JSON.stringify(card, null, 2);
        } else {
          throw new Error(`Unknown or disabled planner tool: ${tc.name}`);
        }
      } catch (err: unknown) {
        isError = true;
        output = `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      const toolMsg: LlmMessage = {
        role: "toolResult",
        toolCallId: tc.id,
        toolName: tc.name,
        content: output,
        isError,
        timestamp: Date.now(),
      };
      allMessages.push(toolMsg);
      turnMessages.push(toolMsg);
    }

    if (submitted) {
      await appendSessionMessages(params.repoRoot, params.docSlug, turnMessages, leafId);
      const planAfter = (await readTextIfExists(planPath)) ?? "";
      return {
        directive: submitted.arguments as unknown as CompileDirective,
        planBefore,
        planAfter,
      };
    }
  }

  throw new Error(
    `Editorial agent exceeded ${MAX_PLANNER_STEPS} steps without returning a compile directive.`,
  );
}
