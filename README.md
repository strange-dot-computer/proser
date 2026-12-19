# Proser

Proser is a dedicated agent harness for writing developer-facing prose across READMEs, documentation, landing pages, and technical articles. It isolates writing from coding-agent prompts, explores multiple ranked drafts automatically, and builds durable taste guides from your editorial feedback so future cold sessions start aligned.

## A dedicated harness for prose

Coding agents are built for precision, edge-case coverage, and closing tasks. Those same strengths pull against clear writing:

- **Optimization mismatch:** Coding harnesses, system prompts, and finely tuned coding skills reward exhaustive caveats and mechanical accuracy. Strong prose requires choosing an altitude, committing to a clear message, and deliberately omitting secondary detail.
- **Literal edit execution:** Models tuned to close coding tasks tend to apply edit requests mechanically instead of stepping back to infer what a comment implies for the structure, pacing, or tone of the whole piece.
- **The technical-boundary trap:** Developer-facing prose sits directly between human readers and complex codebases. Without a coherent editorial plan, models routinely pull internal flags, file paths, and implementation details onto high-level pages.

## Quickstart

**Prerequisites:** Node.js >= 22, `pnpm`, and the `pi` CLI installed on your `PATH` and authenticated with an LLM provider.

Clone this repository locally, then build and link the CLI from source:

```bash
pnpm install && pnpm build
pnpm link --global
```

If you prefer not to link globally, invoke `node /path/to/proser/dist/cli.js` directly.

From any target repository, start an interactive editorial session in your terminal:

```bash
# Optional: discover existing docs and synthesize starter guides (or run /proser-init once in session)
proser init --discover

# Launch a clean-room Pi writing session for a target file
proser pi README.md
```

Ask Proser to plan or draft changes, then review saved alternatives in a second terminal with the interactive comparison UI:

```bash
proser compare
```

`proser compare` displays candidate drafts for blind comparison without modifying your target file. Record a verdict, overall feedback, or line-range annotations; the next turn in `proser pi` picks up your review automatically.

## The editorial loop

```text
  You (proser pi + proser compare)
         │  goals, feedback, blind verdicts, line annotations
         ▼
  ┌────────────────────────────────────────────────────────┐
  │ Editorial Session & Coach                              │
  │ Holds reader, altitude, and brief; reflects on taste   │
  └───────────┬───────────────────────────────┬────────────┘
              │ research / code work          │ drafting briefs
              ▼                               ▼
  ┌───────────────────────┐       ┌────────────────────────┐
  │ Delegated Subagents   │       │ Clean-Room Drafting    │
  │ Stock pi, Paseo, or   │       │ Multi-option drafts,   │
  │ custom coding harness │       │ lint, & rubric ranking │
  └───────────────────────┘       └───────────┬────────────┘
                                              │
                                              ▼
                                  Compounding Taste Guides
                                  (.proser/ & ~/.config/proser/)
```

### Clean-room writing harness

Writing sessions strip away coding prompts, coding tools, and coding-optimized skills. Deep codebase exploration, builds, and code changes run in separate subagents so engineering context stays out of prose generation.

### Principle-driven guidance

Configurable taste and writing-principle guides steer each draft directly. Relying on examples alone pushes models to mimic surface structure without grasping why those choices fit the reader.

### Automatic draft variation and ranking

Instead of returning a single first-pass edit, Proser generates multiple distinct candidates (both fresh from the brief and informed by the existing draft), runs deterministic lint and rubric scoring, and ranks the alternatives automatically.

### Editorial coaching and blind taste discovery

Most engineers recognize strong prose faster than they can specify it upfront. Pairing an editorial coach with blind A/B comparison in `proser compare` turns verdicts and line annotations into concrete, testable preferences.

### Compounding taste memory

As recurring preferences emerge across sessions and reviews, Proser proposes committing them to your repository or global taste guides so new sessions inherit those standards automatically.

## Guides and model configuration

Durable editorial context lives in `.proser/` and can be committed alongside your code:

```text
.proser/
├── config.json         # Model routing, roles, and subagent delegation
├── PRODUCT.md          # Product identity, audience, and core claims
├── TASTE.md            # Voice, style principles, and anti-patterns
├── EDITORIAL.md        # Editorial workflow and decision standards
├── PLANS.md            # Planning conventions
├── WRITER.md           # Drafting principles
├── REVIEW.md           # Review and critique criteria
├── surfaces/           # Surface-specific rules (README, guide, landing page)
├── exemplars/          # Optional reference excerpts by surface
├── plans/              # Optional briefs for individual documents
└── state/              # Self-ignored runtime sessions, drafts, and reviews
```

Personal preferences and defaults layer globally from `~/.config/proser/` (`$XDG_CONFIG_HOME/proser/`) and `~/.proser/`, letting your core writing taste follow you across repositories while each repo overrides product and surface rules.

Model routing is built on `@earendil-works/pi-ai` and supports OAuth subscriptions, API keys, gateways, and local endpoints, with per-role model and reasoning-effort settings in `config.json` (including `roles.lintScanner` and `roles.lintModerator` for the three-tier `REVIEW.md` lint pipeline).

Offline evaluations across real documentation drafts indicated that the **Gemini model family (Helium and above)** performs best on linguistic and prose-taste lints such as distal back-references, heading grammar parallelism, and subtle phrasing checks. Proser keeps model selection user-configured, so configuring a Gemini Helium-tier or higher model for `roles.lintScanner` (and a frontier model for `roles.lintModerator` and `roles.critic`) is a strong default when you have Gemini access.

## Delegation and coding-agent integration

Proser integrates with your coding stack in both directions while keeping engineering tools out of the prose context.

### Delegating engineering work

Writing sessions isolate codebase exploration, snippet verification, builds, and code edits inside separate subagents. Out of the box, `proser pi` runs those tasks with stock standalone `pi`, uses the built-in `pi-ai` researcher for exploration, or invokes a custom command.

If you already rely on another coding harness, Paseo lets you keep it for engineering work: start with `proser pi --paseo` or configure `subagents` in `.proser/config.json` to delegate to Codex, Claude Code, Antigravity, or Pi.

### Driving Proser from your coding agent

When a code change and its documentation belong in the same coding-agent session, you can invoke Proser through its stdio MCP server (`proser mcp`) or directly via the `proser` CLI (`proser --help`). These surfaces complement the primary `proser pi` and `proser compare` workflow for paired code-and-doc updates.

## Architecture and specifications

- [Architecture specification](./docs/specs/architecture.md): Agent boundaries, drafting lifecycle, `.proser/` state model, and system invariants.
- [Lint pipeline specification](./docs/specs/lint-pipeline.md): Three-tier harness-managed lint architecture, `REVIEW.md` compilation, and eval-backed model guidance.
- [Plan format and role contracts](./docs/specs/plan-format-and-prompts.md): Brief conventions, layered taste and surface guides, role contracts, and host integration.
- [Agent guidance](./AGENTS.md): Repository conventions and boundaries for contributors and coding agents.
