# Proser agent guidance

Proser is a lightweight writing harness built on `pi-ai` that separates editorial curation (a stateful Curator with clean taste and host-yieldable code verification) from prose drafting (a managed-lifecycle Writer running in a clean room without coding-agent scaffolding) and non-blocking post-write review passes.

## Architecture references

Read these specifications before designing or modifying core behavior:

- [Architecture specification](./docs/specs/architecture.md)
- [Plan format and role contracts](./docs/specs/plan-format-and-prompts.md)

## Core boundaries

- Preserve the clean-room boundaries defined in [Architecture specification](./docs/specs/architecture.md): neither the Curator nor the Writer loads coding-agent system prompts or Simplified Technical English (STE) reference rules, the Curator never edits target `<doc>.md` directly, and post-write review passes return structured findings without mutating `<doc>.md` unless `autoRepair` is explicitly opted in.
- Keep `.proser/` file state inspectable and resumable across CLI, MCP, and interactive `pi` invocations. Plans (`<doc>.plan.md`) are optional and freeform by default; only negative-constraint feedback graveyards are rejected unconditionally.
- Respect the Writer lifecycle framework: allow short follow-up turns (`continue`) for surgical polishes while rotating to a fresh Writer session (`fresh_section` / `fresh_doc`) on manual edits, structural pivots, stacked tonal corrections, or explicit `--fresh` overrides.
- Support all `pi-ai` providers (including `openai-codex` OAuth, `vercel-ai-gateway`, API keys, and local endpoints) with user-configured per-role model and reasoning-effort routing. Do not hardcode a single model vendor or default model.
- Forward user feedback verbatim from host coordinator prompts to the Curator, and support yielding mechanical repo lookups (`needs_research`) back up to the driving coding agent.

## Documentation register

- Use `writing-specs` and `writing-persistent-content` (`references/internal-technical.md`) when editing files under `docs/specs/`.
- Use `writing-product-docs` (when available) rather than STE reference rules when editing consumer-facing documentation such as root `README.md` or user guides.
- Omit Unicode `U+2014` em dashes in repository documentation and specifications.
