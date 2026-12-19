# Proser agent guidance

Proser is a writing harness built on `pi-ai` and `pi` that separates an interactive Editorial agent (grounded in the repository and backed by an altitude-counterweight Coach), read-only wording exploration (`explore_wording`), multi-candidate drafting (`draft_doc`), blind human comparison (`proser compare`), and standalone `coding_agent` / `exploration_agent` delegation.

## Architecture references

Read these specifications before designing or modifying core behavior:

- [Architecture specification](./docs/specs/architecture.md)
- [Lint pipeline specification](./docs/specs/lint-pipeline.md)
- [Plan format and role contracts](./docs/specs/plan-format-and-prompts.md)

## Core boundaries

- Strip coding-agent system prompts, coding skills, and Simplified Technical English (STE) reference rules from the Editorial and Writer contexts.
- Keep durable configuration and editorial guides at top-level `.proser/` (`config.json`, `PRODUCT.md`, `TASTE.md`, `EDITORIAL.md`, `PLANS.md`, `WRITER.md`, `REVIEW.md`, `surfaces/`, `exemplars/`, optional `plans/`), and store all ephemeral runtime state under `.proser/state/` (self-ignored via `.proser/state/.gitignore`).
- Load global configuration, credentials, and guides from both `$XDG_CONFIG_HOME/proser` (`~/.config/proser/`) and `~/.proser/`, treating `~/.proser/` as canonical when both exist.
- Enforce direct-edit boundaries in `src/pi/intent-guard.ts`: allow direct `edit`/`write` on `.proser/config.json`, `.proser/` guides and plans, and bound in-repo editorial briefs; route documentation prose drafting through `draft_doc` and localized document changes through `patch_doc`; block direct edits under `.proser/state/**`.
- Support all `pi-ai` providers (OAuth subscriptions, API keys, gateways, and local endpoints) with user-configured per-role model and reasoning-effort routing. Do not hardcode a model vendor, default model, or repository names in `src/`. When advising users or configuring `.proser/config.json` for linguistic and prose-taste lints (`roles.lintScanner`, `roles.lintModerator`, `roles.critic`), note that offline evals indicated the Gemini model family (Helium and above) performs best on these lints.
- Keep `lint.forbidEmDash` opt-in (`false` by default) for public users while omitting Unicode `U+2014` em dashes in Proser's own prompts, UI copy, documentation, and specifications.

## Verification

- Run `npm run typecheck`, `npm run build`, and `npm test` after code changes, and verify `dist/cli.js` remains executable.

## Documentation register

- Load `writing-specs` and `writing-persistent-content` (`references/internal-technical.md`) if available when editing files under `docs/specs/`.
- Load `writing-product-docs` if available (rather than STE reference rules) when editing consumer-facing documentation such as root `README.md` or user guides.

Persist ranked wording explorations under `.proser/state/explorations/`. Use explored option references in `patch_doc`; gate unexplored drafting with a repeatable diversification nudge. Run post-publish lint and diff-scoped seam review after patching.
