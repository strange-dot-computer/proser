import type {
  LlmClient,
  LlmMessage,
  LlmRequest,
  LlmToolCall,
  LlmToolDefinition,
} from "../types.js";
import { extractJsonBlock } from "./prompts.js";

const PILLAR_ENUM = ["altitude", "voice_anti_slop", "grounding", "concision"];
const CATEGORY_ENUM = ["structure", "framing", "caveat", "altitude", "jargon", "voice"];
const MARGIN_ENUM = ["A++", "A+", "tie", "B+", "B++"];

const FINDING_SCHEMA = {
  type: "object",
  properties: {
    pillar: { type: "string", enum: PILLAR_ENUM },
    category: { type: "string", enum: CATEGORY_ENUM },
    section: { type: "string", description: "Optional H2 heading or __lead__." },
    quote: { type: "string", description: "Exact verbatim substring from the draft." },
    detail: { type: "string", description: "Why this passage weakens clarity, conviction, or structure." },
    suggestion: { type: "string", description: "Concrete positive reframe." },
  },
  required: ["pillar", "category", "quote", "detail", "suggestion"],
};

const LINT_WARNING_SCHEMA = {
  type: "object",
  properties: {
    rule: { type: "string", description: "Optional short rule name or [id] from REVIEW.md or Author preferences." },
    section: { type: "string", description: "Optional H2 heading or __lead__." },
    quote: { type: "string", description: "Exact verbatim substring from the draft." },
    detail: { type: "string", description: "Specific phrasing suppression, terminology check, or LLM tic hit." },
    suggestion: { type: "string", description: "Concrete positive replacement." },
  },
  required: ["quote", "detail", "suggestion"],
};

export const SUBMIT_VERDICTS_TOOL: LlmToolDefinition = {
  name: "submit_verdicts",
  description: "Submit all factual verification verdicts and end the verification turn.",
  parameters: {
    type: "object",
    properties: {
      verdicts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            claim: { type: "string", description: "Specific command, flag, default, or factual statement." },
            status: {
              type: "string",
              enum: ["verified", "stale", "unshipped", "broken-link", "uncertain"],
            },
            detail: { type: "string", description: "Exact discrepancy or confirmation." },
            sourceAnchor: { type: "string", description: "Optional repo-relative source file path." },
          },
          required: ["claim", "status", "detail"],
        },
      },
    },
    required: ["verdicts"],
  },
};

export const SUBMIT_COMPILE_DIRECTIVE_TOOL: LlmToolDefinition = {
  name: "submit_compile_directive",
  description: "Submit the editorial compile directive and end the planning turn.",
  parameters: {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["continue", "fresh_doc", "fresh_section", "needs_research", "none"],
      },
      anchored: { type: "boolean" },
      targetSection: { type: "string", description: "H2 heading or __lead__ when mode is fresh_section." },
      steerPrompt: { type: "string", description: "Concise editorial intent and structural direction for the Writer." },
      background: { type: "string", description: "Optional verified facts, snippets, or context for the Writer." },
      peerDocs: { type: "array", items: { type: "string" } },
      tonalCorrection: { type: "boolean" },
      researchQuestions: { type: "array", items: { type: "string" } },
      questions: { type: "array", items: { type: "string" } },
      suggestedGuidance: {
        type: "array",
        items: {
          type: "object",
          properties: {
            target: { type: "string" },
            principle: { type: "string" },
            rationale: { type: "string" },
          },
          required: ["target", "principle", "rationale"],
        },
      },
      summary: { type: "string", description: "1-2 sentence summary of the editorial decision." },
    },
    required: ["mode", "summary"],
  },
};

export const SUBMIT_COLD_READ_TOOL: LlmToolDefinition = {
  name: "submit_cold_read",
  description: "Submit first-time reader findings and end the review.",
  parameters: {
    type: "object",
    properties: {
      findings: {
        type: "array",
        items: {
          type: "object",
          properties: {
            status: {
              type: "string",
              enum: ["blocking-friction", "unearned-jargon", "cadence-drop", "dead-weight", "ok"],
            },
            section: { type: "string" },
            detail: { type: "string" },
          },
          required: ["status", "detail"],
        },
      },
    },
    required: ["findings"],
  },
};

const PILLAR_SCORE_SCHEMA = {
  type: "object",
  properties: {
    altitude: { type: "integer", minimum: 1, maximum: 5 },
    voice_anti_slop: { type: "integer", minimum: 1, maximum: 5 },
    grounding: { type: "integer", minimum: 1, maximum: 5 },
    concision: { type: "integer", minimum: 1, maximum: 5 },
  },
  required: PILLAR_ENUM,
};

export const SUBMIT_EDITORIAL_REVIEW_TOOL: LlmToolDefinition = {
  name: "submit_review",
  description: "Submit the 4-pillar editorial review (1-5 scale) and end the review.",
  parameters: {
    type: "object",
    properties: {
      status: { type: "string", enum: ["pass", "critique"] },
      pillars: PILLAR_SCORE_SCHEMA,
      summary: { type: "string", description: "1-2 sentence candid editorial verdict." },
      findings: { type: "array", maxItems: 3, items: FINDING_SCHEMA },
      lintWarnings: {
        type: "array",
        maxItems: 5,
        description: "Optional non-blocking review lints from REVIEW.md, Author preferences, or specific LLM tics, surfaced even when all 4 pillars pass (>= 3).",
        items: LINT_WARNING_SCHEMA,
      },
      preferenceSignals: {
        type: "array",
        description: "Optional list of [id]-tagged author preferences clearly met or violated by this draft.",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            status: { type: "string", enum: ["met", "violated"] },
          },
          required: ["id", "status"],
        },
      },
    },
    required: ["status", "pillars", "summary", "findings"],
  },
};

export const SUBMIT_PAIRWISE_REVIEW_TOOL: LlmToolDefinition = {
  name: "submit_pairwise_review",
  description: "Submit 1-5 pillar scores for Draft A and Draft B, the winner, rationale, and any remaining defects.",
  parameters: {
    type: "object",
    properties: {
      winner: { type: "string", enum: ["A", "B", "tie"] },
      scoresA: PILLAR_SCORE_SCHEMA,
      scoresB: PILLAR_SCORE_SCHEMA,
      rationale: { type: "string", description: "2-3 sentences explaining the decisive difference for a first-time reader." },
      remainingDefects: { type: "array", maxItems: 3, items: FINDING_SCHEMA },
      lintWarnings: {
        type: "array",
        maxItems: 5,
        description: "Optional non-blocking review lints still present in the winning draft from REVIEW.md, Author preferences, or specific LLM tics.",
        items: LINT_WARNING_SCHEMA,
      },
      preferenceAttribution: {
        type: "array",
        description: "Optional list of [id]-tagged author preferences that noticeably favored Draft A or Draft B.",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            favored: { type: "string", enum: ["A", "B", "neither"] },
            note: { type: "string" },
          },
          required: ["id", "favored"],
        },
      },
    },
    required: ["winner", "scoresA", "scoresB", "rationale"],
  },
};

export const SUBMIT_EVAL_PAIRWISE_TOOL: LlmToolDefinition = {
  name: "submit_pairwise_review",
  description: "Submit the offline eval pairwise comparison verdict and end the review.",
  parameters: {
    type: "object",
    properties: {
      margin: { type: "string", enum: MARGIN_ENUM },
      pillars: {
        type: "object",
        properties: {
          altitude: { type: "string", enum: MARGIN_ENUM },
          voice_anti_slop: { type: "string", enum: MARGIN_ENUM },
          grounding: { type: "string", enum: MARGIN_ENUM },
          concision: { type: "string", enum: MARGIN_ENUM },
        },
        required: PILLAR_ENUM,
      },
      criteria: {
        type: "object",
        description: "Optional map of dynamic criterion IDs to pairwise margins when criteria are supplied.",
        additionalProperties: { type: "string", enum: MARGIN_ENUM },
      },
      rationale: { type: "string", description: "2-3 sentences explaining the decisive difference for a first-time reader." },
      remainingDefects: { type: "array", maxItems: 3, items: FINDING_SCHEMA },
    },
    required: ["margin", "pillars", "rationale"],
  },
};

export const SUBMIT_DRAFT_OPTIONS_TOOL: LlmToolDefinition = {
  name: "submit_draft_options",
  description:
    "Submit one independently drafted Markdown option and its angle summary.",
  parameters: {
    type: "object",
    properties: {
      options: {
        type: "array",
        minItems: 1,
        maxItems: 1,
        items: {
          type: "object",
          properties: {
            angle: {
              type: "string",
              description: "One concise sentence describing how this option frames or structures the material.",
            },
            markdown: {
              type: "string",
              description: "The complete Markdown draft for this option (full document or target section only).",
            },
          },
          required: ["angle", "markdown"],
        },
      },
      gaps: {
        type: "array",
        description: "Optional blocking factual gaps if drafting cannot proceed cleanly.",
        items: {
          type: "object",
          properties: {
            question: { type: "string" },
            reason: { type: "string" },
          },
          required: ["question", "reason"],
        },
      },
    },
    required: ["options"],
  },
};

export const SUBMIT_ALIGNMENT_TOOL: LlmToolDefinition = {
  name: "submit_alignment",
  description:
    "Submit an optional short coaching whisper for the editorial agent and 0 to 2 candidate taste hypothesis updates.",
  parameters: {
    type: "object",
    properties: {
      whisper: {
        type: "string",
        description:
          "1-2 sentence observational taste or calibration note whenever you record/refine/reinforce taste or spot a framing sensibility or promotion-ready preference (never a task directive, tool instruction, or paraphrase of the user's request; omit only when the turn has no taste or calibration signal).",
      },
      mutations: {
        type: "array",
        maxItems: 2,
        items: {
          type: "object",
          properties: {
            kind: {
              type: "string",
              enum: ["add", "refine", "reinforce", "note", "drop"],
            },
            explicit: { type: "boolean", description: "True for a direct, reusable author directive on add or refine." },
            sourceContent: {
              type: "string",
              description: "Optional complete source guide with the moved preference removed, for an explicit refine that moves a woven preference out of taste or a surface guide.",
            },
            integratedContent: {
              type: "string",
              description: "Optional full woven Markdown guide for an explicit add or refine targeting taste or surface.",
            },
            target: {
              type: "string",
              enum: ["taste", "writer", "review", "product", "surface"],
              description: "Destination guide on refine: taste (.proser/TASTE.md for universal voice/style), writer (.proser/WRITER.md for drafting-only prose craft and rhythm), review (.proser/REVIEW.md for reviewer-only lints, LLM tics, suppressions, or conditional checks), product (.proser/PRODUCT.md for product positioning and scope boundaries), or surface (.proser/surfaces/<surface>.md for rules specific to one document surface).",
            },
            surfaces: {
              type: "array",
              items: { type: "string" },
              description: "Optional surface slug(s) for refine when scoping or re-routing a rule to .proser/surfaces/<surface>.md.",
            },
            id: { type: "string", description: "Existing preference id for refine, reinforce, note, or drop." },
            title: { type: "string", description: "Optional updated short title for refine." },
            rule: { type: "string", description: "Refined plain-text craft rule for refine." },
            note: { type: "string", description: "Surface exception or context note for note." },
            reason: { type: "string", description: "Brief reason why this hypothesis was falsified or unhelpful (for drop)." },
            entry: {
              type: "object",
              description: "New preference entry for add.",
              properties: {
                id: { type: "string" },
                title: { type: "string" },
                rule: { type: "string" },
                target: {
                  type: "string",
                  enum: ["taste", "writer", "review", "product", "surface"],
                  description: "Where this rule belongs: taste (.proser/TASTE.md for universal voice/style), writer (.proser/WRITER.md for drafting-only prose craft and rhythm), review (.proser/REVIEW.md for reviewer-only lints, LLM tics, suppressions, or cross-doc checks), product (.proser/PRODUCT.md for product positioning and factual scope), or surface (.proser/surfaces/<surface>.md for craft specific to one document type; pair with surfaces).",
                },
                surfaces: { type: "array", items: { type: "string" } },
              },
              required: ["id", "title", "rule"],
            },
          },
          required: ["kind"],
        },
      },
    },
    required: ["mutations"],
  },
};

export function findTerminalToolCall(
  toolCalls: readonly LlmToolCall[],
  toolName: string,
): LlmToolCall | undefined {
  return toolCalls.find((tc) => tc.name === toolName);
}

export function tryExtractJsonBlock<T>(text: string): { ok: true; value: T } | { ok: false; error: unknown } {
  try {
    return { ok: true, value: extractJsonBlock<T>(text) };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Run a single-shot structured subagent with a schema-backed terminal tool.
 * Accepts the terminal tool call directly; falls back to JSON text extraction if the provider
 * replied in JSON without calling the tool, or nudges once when the model replied in plain prose.
 */
export async function completeWithTerminalTool<T>(params: {
  llm: LlmClient;
  request: Omit<LlmRequest, "tools">;
  tool: LlmToolDefinition;
  retryInvalidOutput?: boolean;
}): Promise<T> {
  const messages: LlmMessage[] = [...params.request.messages];

  const attempts = params.retryInvalidOutput === false ? 1 : 2;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const response = await params.llm.complete({
      ...params.request,
      messages,
      tools: [params.tool],
    });

    const toolCall = findTerminalToolCall(response.toolCalls, params.tool.name);
    if (toolCall) {
      return toolCall.arguments as T;
    }

    const parsed = tryExtractJsonBlock<T>(response.text);
    if (parsed.ok) {
      return parsed.value;
    }

    if (attempt === attempts - 1) {
      throw parsed.error;
    }

    messages.push(
      {
        role: "assistant",
        content: response.text,
        ...(response.toolCalls.length ? { toolCalls: response.toolCalls } : {}),
      },
      {
        role: "user",
        content: `Submit your final structured result now by calling \`${params.tool.name}\`.`,
      },
    );
  }

  throw new Error(`Model did not call ${params.tool.name}.`);
}

export const SUBMIT_LINT_SCAN_TOOL: LlmToolDefinition = {
  name: "submit_lint_scan",
  description: "Submit grounded lint candidates.",
  parameters: {
    type: "object",
    properties: { findings: { type: "array", items: { ...LINT_WARNING_SCHEMA, required: ["rule", "quote", "detail", "suggestion"] } } },
    required: ["findings"],
  },
};

export const SUBMIT_LINT_MODERATION_TOOL: LlmToolDefinition = {
  name: "submit_lint_moderation",
  description: "Return a verdict for every candidate ID.",
  parameters: {
    type: "object",
    properties: {
      verdicts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            verdict: { type: "string", enum: ["keep_blocking", "keep_advisory", "drop"] },
            dropReason: { type: "string" },
            suggestion: { type: "string" },
          },
          required: ["id", "verdict"],
        },
      },
    },
    required: ["verdicts"],
  },
};

export const SUBMIT_COMPILED_REVIEW_TOOL: LlmToolDefinition = {
  name: "submit_compiled_review",
  description: "Classify review rules for harness execution.",
  parameters: {
    type: "object",
    properties: {
      rules: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            rule: { type: "string" },
            kind: { type: "string", enum: ["deterministic", "focused_scan", "macro_reviewer"] },
            lens: { type: "string" },
            check: { type: "string", enum: ["heading-trailing-period", "unformatted-keyword-heading", "repeated-opener", "em-dash", "banned-pattern"] },
            patterns: { type: "array", items: { type: "string" } },
            keywords: { type: "array", items: { type: "string" } },
            minRun: { type: "integer" },
          },
          required: ["id", "rule", "kind"],
        },
      },
    },
    required: ["rules"],
  },
};

export const SUBMIT_GUIDE_AUDIT_TOOL: LlmToolDefinition = {
  name: "submit_guide_audit",
  description: "Submit editorial findings and optional guide replacements for the author's approval.",
  parameters: {
    type: "object",
    properties: {
      findings: { type: "array", items: { type: "string" } },
      proposals: {
        type: "array",
        items: {
          type: "object",
          properties: {
            file: { type: "string", description: "Guide path relative to .proser/." },
            summary: { type: "string", description: "Explain what the replacement changes." },
            content: { type: "string", description: "Complete replacement Markdown." },
          },
          required: ["file", "summary", "content"],
        },
      },
    },
    required: ["findings"],
  },
};
