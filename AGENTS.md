# Proser agent guidance

Proser is a writing harness built on `pi-ai` and `pi` primitives that separates codebase research, document-plan moderation, zero-context prose compilation, and independent verification.

## Architecture references

Read these specifications before designing or modifying core behavior:

- [Architecture specification](./docs/specs/architecture.md)
- [Plan format and role contracts](./docs/specs/plan-format-and-prompts.md)

## Core boundaries

- Preserve the role firewalls defined in [Architecture specification](./docs/specs/architecture.md): the Editorial Planner never edits target prose directly, the Zero-Context Writer has zero conversation history and zero source-code read tools, and the Verifier and Cold-Reader return structured verdicts to the Planner without mutating `<doc>.md`.
- Keep `.proser/` file state authoritative and resumable across CLI, MCP, and interactive `pi` invocations. Never store authoritative plan state exclusively inside an opaque chat transcript.
- Strip coding-agent scaffolding, coding tools, and Simplified Technical English (STE) reference rules from the Zero-Context Writer context.
- Support all `pi-ai` providers (including `openai-codex` subscription OAuth, API keys, and local endpoints) with per-role model and reasoning-effort configuration. Do not hardcode a single model vendor or force high reasoning effort on the Writer or Cold-Reader roles.
- Forward user feedback verbatim from host coordinator prompts to the Editorial Planner. Do not convert user tone or pacing notes into prescriptive rule checklists before the Planner sees them.

## Documentation register

- Use `writing-specs` and `writing-persistent-content` (`references/internal-technical.md`) when editing files under `docs/specs/`.
- Use `writing-product-docs` (when available) rather than STE reference rules when editing consumer-facing documentation such as root `README.md` or user guides.
- Omit Unicode `U+2014` em dashes in repository documentation and specifications.
