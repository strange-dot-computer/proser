import { z } from "zod";
import { handleEval, PI_EVAL_FLAG } from "../eval/command.js";
import type { PiEvalRuntime } from "../eval/command.js";
import { PiAiClient } from "../llm/pi-ai-client.js";
import type { PiGuardContextLike } from "./intent-guard.js";
import { createDraftClassifier, createPiAwareLlmClient } from "./model-bridge.js";

interface PiEvalApi {
  registerFlag(name: string, options: { description: string; type: "string" }): void;
  getFlag(name: string): string | boolean | undefined;
  on(event: "session_start", handler: (event: unknown, ctx: PiGuardContextLike) => Promise<void>): void;
}

const requestSchema = z.object({
  positionals: z.tuple([z.enum(["calibrate", "run"])]),
  flags: z.record(z.union([z.string(), z.boolean()])),
});

export function createPiEvalRuntime(ctx: PiGuardContextLike): PiEvalRuntime {
  const cacheKey = "pi-registry-v1";
  return {
    llm: createPiAwareLlmClient(ctx, new PiAiClient()),
    cacheKey,
    forConfig(config) {
      return {
        cacheKey,
        classify: createDraftClassifier(ctx, ctx.signal, config.intentGuard),
        tasteContext: ctx,
      };
    },
  };
}

export default function registerPiEvalExtension(pi: PiEvalApi): void {
  pi.registerFlag(PI_EVAL_FLAG, { description: "Run a Proser eval request in Pi print mode", type: "string" });
  pi.on("session_start", async (_event, ctx) => {
    const raw = pi.getFlag(PI_EVAL_FLAG);
    if (typeof raw !== "string") return;
    try {
      const { positionals, flags } = requestSchema.parse(JSON.parse(raw));
      await handleEval(ctx.cwd, positionals, flags, createPiEvalRuntime(ctx));
    } catch (error) {
      process.exitCode = 1;
      console.error(error instanceof Error ? error.message : String(error));
    }
  });
}
