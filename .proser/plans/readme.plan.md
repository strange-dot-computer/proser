# README.md (Plan)

## Locked invariants

- **Audience:** Engineers and technical founders landing on the repository who already use coding agents and want stronger developer-facing writing (READMEs, docs, landing pages, articles).
- **Page job:** Explain why Proser exists as a dedicated writing harness, show the interactive editorial loop in action from a local source checkout, and position guides, configuration, and coding-agent integration cleanly.
- **Core positioning:**
  - Proser is a dedicated agent harness for writing prose, starting with developer-facing documentation, READMEs, landing pages, and articles.
  - Frame coding-harness friction respectfully as a mismatch of optimization goals: coding harnesses, system prompts, and finely tuned coding skills optimize for precision, edge-case completeness, and task execution, whereas strong prose requires choosing an altitude, crafting a message, and omitting secondary detail.
  - Frame literal edit-following in plain behavioral terms (models optimized to close tasks tend to execute edit instructions literally instead of stepping back to infer what a request implies for the broader piece), without post-training jargon.
  - Emphasize why developer-facing prose is uniquely hard: sitting at the boundary of human readers and technical reality constantly tempts models to drop implementation details without a coherent plan.
- **Scope boundaries:**
  - Lead with the interactive `proser pi` and `proser compare` workflow as the primary product surface.
  - Frame `proser mcp` and the `proser` CLI (`plan`, `compile`, `revise`, `verify`, `cold-read`, `critique`) concisely in evergreen present tense as secondary integration surfaces for paired code-and-doc updates alongside the primary interactive workflow (do not label the CLI "headless").
  - Omit `proser eval` (legacy artifact from an older direction).
  - Omit npm/npx distribution instructions; document building and running from a local clone.
  - Omit hardcoded release version numbers (repo manifest, CLI banner, and branch naming are currently unsynced).
  - Hold README altitude: describe mechanisms conceptually without enumerating internal tool schemas, slash-command catalogs, or `.proser/state/` internals.
- **Verified proof artifacts and prerequisites:**
  - Requirements: Node.js >= 22, `pnpm`, and the `pi` CLI installed and authenticated for `proser pi`.
  - Build from source: `pnpm install && pnpm build` (producing executable `dist/cli.js`), then expose `proser` via `pnpm link --global` (or invoke `node /path/to/proser/dist/cli.js`).
  - Interactive flow inside a target repo: optional `proser init --discover` (or `/proser-init` once inside Pi) to discover docs and synthesize starter guides, `proser pi README.md` to start a clean-room editorial terminal session, and `proser compare` to open the terminal A/B comparison and annotation UI without mutating the target file.
  - Durable workspace layout: `.proser/` holds `config.json`, `PRODUCT.md`, `TASTE.md`, `EDITORIAL.md`, `PLANS.md`, `WRITER.md`, `REVIEW.md`, `surfaces/`, `exemplars/`, and optional `plans/`; ephemeral runtime state stays under self-ignored `.proser/state/`. Global guides and config layer from `~/.config/proser/` (`$XDG_CONFIG_HOME/proser/`) and `~/.proser/`.
  - Model routing: built on `@earendil-works/pi-ai`, supporting OAuth subscriptions, API keys, gateways, and local endpoints, with per-role model and reasoning-effort settings.
  - Delegation: `proser pi` separates repo research and code work into configurable subagents. By default it uses stock standalone `pi` (or the built-in `pi-ai` researcher for exploration), and with Paseo (`proser pi --paseo`, `/proser-paseo on`, or `subagents` config) it delegates to whichever coding harness you already have configured (such as Codex, Claude Code, Antigravity, or Pi), or to a custom command.
- **Canonical links:**
  - `./docs/specs/architecture.md`
  - `./docs/specs/plan-format-and-prompts.md`
  - `./AGENTS.md`

## Active angle

- **Opening (`# Proser`):** Two crisp, value-led sentences asserting benefits directly inside product declarations (no stuffy connective filler like "The result is...").
- **`## A dedicated harness for prose`:** Razor-short, direct bullets (no forward-counting lead-in) covering:
  1. Optimization mismatch in coding harnesses (coding prompts, internal mechanics, and coding-tuned skills pull eloquent models toward exhaustive caveats over deliberate altitude).
  2. Literal order-following in task-completion models (executing edits mechanically instead of stepping back to infer what the request means for the broader artifact).
  3. The technical-boundary altitude trap in developer-facing writing (implementation details leaking haphazardly without an editorial plan).
- **`## Quickstart`:** Concrete local source-build commands above the deeper mechanism breakdown:
  - Note Node >= 22, `pnpm`, and an authenticated `pi` CLI as prerequisites.
  - Clone, `pnpm install && pnpm build`, and `pnpm link --global` (or run `node dist/cli.js`).
  - Inside a repository: `proser init --discover` (with an inline comment noting `/proser-init` in session rather than repeating it in prose), `proser pi README.md`, and `proser compare` (keep high-altitude; omit low-level display flags like `--viewport`/`--flow`).
- **`## The editorial loop`:** Two-branch architectural diagram (Editorial Session & Coach branching into Delegated Subagents and Clean-Room Drafting, feeding Compounding Taste Guides) followed directly by the core techniques at conceptual altitude (no empty forward-counting list lead-in):
  - **Clean-room writing harness:** Strips coding system prompts, coding tools, and coding-optimized skills from writing sessions while delegating codebase research or code changes to separate subagents (stock `pi`, your existing coding harness through Paseo, or a custom command).
  - **Principle-driven guidance:** Uses configurable taste and writing-principle guides rather than relying on examples alone, which models tend to mimic structurally without grasping context.
  - **Automatic draft variation and ranking:** Generates multiple distinct drafts (clean-room and context-aware), runs deterministic lint and rubric scoring, and ranks alternatives automatically instead of returning a single first-pass edit.
  - **Editorial coaching and blind taste discovery:** Pairs the editorial agent with a reflective coach and blind comparison (`proser compare`) so feedback, rankings, and line annotations reveal personal taste that is hard to articulate upfront.
  - **Compounding taste memory:** Surfaces recurring preferences and proposes committing them to repo or global taste guides so future cold sessions start aligned without re-running long calibration loops.
- **`## Guides and model configuration`:** Scannable `.proser/` directory tree showing durable committed guides vs self-ignored `.proser/state/`, followed by crisp prose on global layering (`~/.config/proser/` and `~/.proser/`) and `@earendil-works/pi-ai` provider/per-role routing.
- **`## Delegation and coding-agent integration`:** Tight two-part section covering both directions at conceptual altitude:
  - **Delegating engineering work:** When Proser needs deep codebase exploration, code edits, builds, or snippet verification, it delegates to stock standalone `pi` by default, or if you already rely on another coding harness, routes through Paseo (`proser pi --paseo`) to Codex, Claude Code, Antigravity, or Pi (or a custom command) so your tuned coding setup handles engineering work without entering the prose context.
  - **Driving Proser from your coding agent:** Secondary integration via `proser mcp` and the `proser` CLI for paired code-and-doc updates (keep high-altitude; omit inline subcommand lists and do not call the CLI "headless").
- **`## Architecture and specifications`:** Links to `docs/specs/architecture.md`, `docs/specs/plan-format-and-prompts.md`, and `AGENTS.md`.
