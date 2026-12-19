import {
  clampThinkingLevel,
  type Api,
  type AssistantMessage,
  type Model,
  type Context,
  type Message,
  type Models,
  type SimpleStreamOptions,
  type ThinkingLevel,
  type Tool,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type {
  LlmClient,
  LlmMessage,
  LlmRequest,
  LlmResponse,
  LlmToolCall,
  ReasoningEffort,
} from "../types.js";
import { FileCredentialStore } from "./credential-store.js";

function toPiMessages(
  messages: LlmMessage[],
  provider: string,
  modelId: string,
  api: AssistantMessage["api"],
): Message[] {
  const result: Message[] = [];
  const now = Date.now();
  for (const msg of messages) {
    if (msg.role === "user") {
      result.push({
        role: "user",
        content: msg.content,
        timestamp: msg.timestamp ?? now,
      });
    } else if (msg.role === "assistant") {
      const content: AssistantMessage["content"] = [];
      if (msg.content) {
        content.push({ type: "text", text: msg.content });
      }
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          content.push({
            type: "toolCall",
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments as Record<string, never>,
            ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
          });
        }
      }
      result.push({
        role: "assistant",
        content,
        api,
        provider,
        model: modelId,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: msg.toolCalls && msg.toolCalls.length > 0 ? "toolUse" : "stop",
        timestamp: msg.timestamp ?? now,
      });
    } else if (msg.role === "toolResult") {
      result.push({
        role: "toolResult",
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        content: [{ type: "text", text: msg.content }],
        isError: Boolean(msg.isError),
        timestamp: msg.timestamp ?? now,
      });
    }
  }
  return result;
}

function mapReasoning(
  effort: ReasoningEffort,
  model: { reasoning?: boolean },
): ThinkingLevel | undefined {
  if (effort === "none" || !model.reasoning) {
    return undefined;
  }
  return effort;
}

export class PiAiClient implements LlmClient {
  readonly models: Models;

  constructor(models?: Models) {
    this.models =
      models ??
      builtinModels({
        credentials: new FileCredentialStore(),
      });
  }

  supportsPromptCache(provider: string, model: string): boolean {
    return Boolean(this.models.getModel(provider, model)?.promptCache);
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const model = this.models.getModel(request.provider, request.model);
    if (!model) {
      throw new Error(
        `Model "${request.model}" not found for provider "${request.provider}". Check .proser/config.json or run \`proser auth status\`.`,
      );
    }

    return completePiRequest(request, model, (context, options) =>
      this.models.completeSimple(model, context, options));
  }
}

export async function completePiRequest(
  request: LlmRequest,
  model: { api: Api; reasoning?: boolean },
  complete: (context: Context, options: SimpleStreamOptions) => Promise<AssistantMessage>,
): Promise<LlmResponse> {
  const piTools: Tool[] | undefined =
    request.tools && request.tools.length > 0
      ? request.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        }))
      : undefined;

  const context: Context = {
    systemPrompt: request.systemPrompt,
    messages: toPiMessages(
      request.messages,
      request.provider,
      request.model,
      model.api,
    ),
    ...(piTools ? { tools: piTools } : {}),
  };

  const options: SimpleStreamOptions = {};
  const mappedLevel = mapReasoning(request.reasoning, model);
  if (mappedLevel) {
    const clamped = clampThinkingLevel(model as Model<Api>, mappedLevel);
    if (clamped !== "off") {
      options.reasoning = clamped;
    }
  }
  if (request.maxTokens !== undefined) {
    options.maxTokens = request.maxTokens;
  }
  if (request.temperature !== undefined) {
    options.temperature = request.temperature;
  }

  if (request.sessionId !== undefined) options.sessionId = request.sessionId;

  const response = await complete(context, options);
  if (response.stopReason === "error") {
    throw new Error(
      `LLM request failed for role "${request.role}" (${request.provider}/${request.model}): ${response.errorMessage ?? "unknown error"}`,
    );
  }

  const textParts: string[] = [];
  const toolCalls: LlmToolCall[] = [];
  for (const block of response.content) {
    if (block.type === "text") {
      textParts.push(block.text);
    } else if (block.type === "toolCall") {
      toolCalls.push({
        id: block.id,
        name: block.name,
        arguments: (block.arguments ?? {}) as Record<string, unknown>,
        ...(block.thoughtSignature ? { thoughtSignature: block.thoughtSignature } : {}),
      });
    }
  }

  return {
    text: textParts.join("\n").trim(),
    toolCalls,
    stopReason: response.stopReason,
    usage: {
      input: response.usage.input,
      output: response.usage.output,
      totalTokens: response.usage.totalTokens,
      cacheRead: response.usage.cacheRead,
      cacheWrite: response.usage.cacheWrite,
    },
  };
}
