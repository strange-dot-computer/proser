import { completePiRequest } from "../llm/pi-ai-client.js";
import type { DraftClassifier } from "../roles/fork-drafter.js";
import type { LlmClient, RoleModelConfig } from "../types.js";
import type { PiGuardContextLike, PiClassifierModelLike } from "./intent-guard.js";

export function createPiAwareLlmClient(ctx: PiGuardContextLike, fallback?: LlmClient): LlmClient {
  return {
    supportsPromptCache(provider, model) {
      const registered = ctx.modelRegistry?.find(provider, model);
      return Boolean(registered && "promptCache" in registered && registered.promptCache)
        || Boolean(fallback?.supportsPromptCache?.(provider, model));
    },
    async complete(request) {
      const registry = ctx.modelRegistry;
      const model = registry?.find(request.provider, request.model);
      const hasAuth = model
        ? (registry?.hasConfiguredAuth?.(model)
            ?? (registry?.getAvailable
              ? registry.getAvailable().some((candidate) => candidate.provider === model.provider && candidate.id === model.id)
              : true))
        : false;
      if (!registry || !model || !hasAuth) {
        if (fallback) return fallback.complete(request);
        throw new Error(`Model "${request.provider}/${request.model}" is unavailable or unauthenticated in Pi's model registry.`);
      }
      return completePiRequest(request, model, (context, options) =>
        registry.streamSimple(model, context, { ...options, signal: ctx.signal }).result());
    },
  };
}

export function createDraftClassifier(
  ctx: PiGuardContextLike,
  signal = ctx.signal,
  configured?: RoleModelConfig,
): DraftClassifier | undefined {
  const registry = ctx.modelRegistry;
  if (!registry?.classify) return undefined;
  const classify = registry.classify.bind(registry);
  const explicit = configured?.provider && configured.model
    ? { provider: configured.provider, id: configured.model }
    : undefined;
  const desired = explicit ?? { provider: "opencode", id: "jev-1.14" };
  const preferred = registry.findOfType?.("classifier", desired.provider, desired.id);
  let available: Promise<readonly PiClassifierModelLike[]> | undefined;
  return async (state, questions) => {
    try {
      let selected = preferred;
      if (!selected) {
        available ??= registry.getAvailableOfType?.("classifier");
        const models = await available;
        selected = models?.find((candidate) => candidate.provider === desired.provider && candidate.id === desired.id)
          ?? (explicit ? undefined : models?.[0]);
      }
      if (!selected) return undefined;
      const result = await classify(selected, { state, questions }, { signal });
      if (result.stopReason !== "stop") return undefined;
      return result.answers;
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  };
}
