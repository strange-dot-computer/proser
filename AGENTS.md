# Proser agent guidance

Proser is a writing harness built on `pi-ai` and `pi` that separates an interactive Editorial agent (grounded in the repository and backed by an altitude-counterweight Coach), read-only wording exploration (`explore_wording`), opt-in multi-candidate drafting (`draft_alternatives`), blind human comparison (`proser compare`), and standalone `coding_agent` / `exploration_agent` delegation.

## Architecture references

Read these specifications before designing or modifying core behavior:

- [Interactive direct authoring and exemplar capture](./docs/specs/v3-direct-authoring.md)
- [Architecture specification](./docs/specs/architecture.md)
- [Lint pipeline specification](./docs/specs/lint-pipeline.md)
- [Plan format and role contracts](./docs/specs/plan-format-and-prompts.md)

## Core boundaries

- Strip coding-agent system prompts, coding skills, and Simplified Technical English (STE) reference rules from the Editorial and Writer contexts.
- Keep durable configuration and editorial guides at top-level `.proser/` (`config.json`, `PRODUCT.md`, `TASTE.md`, `EDITORIAL.md`, `PLANS.md`, `WRITER.md`, `REVIEW.md`, `surfaces/`, `exemplars/`, optional `plans/`), and store all ephemeral runtime state under `.proser/state/` (self-ignored via `.proser/state/.gitignore`).
- Load global configuration, credentials, and guides from both `$XDG_CONFIG_HOME/proser` (`~/.config/proser/`) and `~/.proser/`, treating `~/.proser/` as canonical when both exist.
- Use native `edit` and `write` for target Markdown, guides, configuration, and bound briefs. Block native edits under `.proser/state/` and prose writes through shell redirects.
- Review successful native target Markdown writes in Pi's `tool_result` hook. Keep `REVIEW.md` rules verbatim. Scope automatic fixes to deterministic and moderated blocking findings, and preserve wording dictated by the author.
- Treat orientation guides as author-owned prose. Queue human edits and accepted comparison picks for explicit exemplar capture. Retrieve matching before/after pairs for the active turn and optional drafting helpers.
- Support all `pi-ai` providers (OAuth subscriptions, API keys, gateways, and local endpoints) with user-configured per-role model and reasoning-effort routing. Do not hardcode a model vendor, default model, or repository names in `src/`. When advising users or configuring `.proser/config.json` for linguistic and prose-taste lints (`roles.lintScanner`, `roles.lintModerator`, `roles.critic`), note that offline evals indicated the Gemini model family (Helium and above) performs best on these lints.
- Keep `lint.forbidEmDash` opt-in (`false` by default) for public users while omitting Unicode `U+2014` em dashes in Proser's own prompts, UI copy, documentation, and specifications.

## Verification

- Run `npm run typecheck`, `npm run build`, and `npm test` after code changes, and verify `dist/cli.js` remains executable.

## Documentation register

- Load `writing-specs` and `writing-persistent-content` (`references/internal-technical.md`) if available when editing files under `docs/specs/`.
- Load `writing-product-docs` if available (rather than STE reference rules) when editing consumer-facing documentation such as root `README.md` or user guides.

Persist wording explorations in `.proser/state/explorations/` and draft alternatives in `.proser/state/runs/`. Publish a selected alternative through native edits or explicit `select_draft`.
