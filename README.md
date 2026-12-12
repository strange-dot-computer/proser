# Proser

A lightweight writing harness for technical product documentation, READMEs, guides, blog posts, and landing pages. Proser runs outside heavyweight coding-agent prompts, separating editorial curation from clean-room prose writing while letting a driving coding agent handle mechanical repository research.

```text
  Host coding agent (agy / Claude Code / Codex) or human CLI
         ▲                      │
         │ needs_research /     │ verbatim user feedback +
         │ review findings      │ host-verified facts
         │                      ▼
   ┌────────────────────────────────────────────────────────────┐
   │ 1. Editorial Curator (stateful per doc)                    │
   │    Owns reader, altitude, arc, optional brief, and         │
   │    decides whether to continue or rotate the Writer        │
   └────────────────────────────┬───────────────────────────────┘
                                │ brief + delta steer + background
                                │ + peer docs + current draft
                                ▼
   ┌────────────────────────────────────────────────────────────┐
   │ 2. Writing Agent (managed short-lived session, Taste.md)   │
   │    Clean room with no coding prompt or STE rules; takes    │
   │    short follow-ups and rotates fresh before patch rot     │
   └────────────────────────────┬───────────────────────────────┘
                                ▼
        Updated <doc>.md + non-blocking lint & review passes
```

## Why a dedicated writing harness

General-purpose coding agents are primed to audit implementation details, enforce strict compliance checklists, and patch code incrementally. When you iterate on a README or guide in that environment, feedback piles up into overlapping negative rules and strong writing models collapse into defensive disclaimers and stiff sentences.

Proser strips away coding-agent scaffolding while keeping you in direct control of the prose:

- **Two agents with distinct lifecycles:** A stateful **Curator** holds editorial memory, audience altitude, and an optional freeform brief (`<doc>.plan.md`), while a **Writer** runs in a clean room with beat-to-beat craft evaluation. The Writer accepts short follow-up turns (`continue`) for surgical polishes and rotates to a fresh session (`fresh_section` or `fresh_doc`) whenever feedback turns structural, tonal, or circular.
- **Composable named guidance files:** Drop `TASTE.md` (shared Curator + Writer taste), `PROSE.md` (Writer prose craft), `PLANS.md` (brief conventions), `CURATOR.md` (altitude rules), `REVIEW.md` (cold-reader rubric), or `.proser/surfaces/<surface>.md` into `~/.config/proser/`, `.proser/`, or the repo root, or wire explicit paths/arrays in `.proser/config.json`.
- **Host-yieldable research:** When driven by a coding agent (`researchMode: "host"`), Proser yields mechanical codebase questions (`needs_research`) back up to the host agent on its existing subscription quota instead of duplicating repo search on separate API calls.
- **Non-blocking review passes:** Deterministic checks (broken relative links, duplicate headings, optional em-dash and `bannedPatterns` rules) plus optional Cold-Reader and Factual Verifier passes surface issues cleanly instead of silently rewriting prose behind your back.
- **Pluggable backends:** Built on `@earendil-works/pi-ai`, Proser works with any user-configured provider and model (`vercel-ai-gateway`, `openai-codex` OAuth, API keys, or local endpoints) with per-role reasoning effort.

## Surfaces

- **MCP server (`proser mcp`):** Lets host coding agents drive `proser_revise`, answer `needs_research` yields, and override Writer lifecycle (`continue`, `fresh`, `clean_slate`, `section`).
- **CLI (`proser`):** Runs `proser init`, `proser scan`, `proser plan`, `proser compile`, `proser revise`, `proser verify`, and `proser cold-read`.

## Architecture and specifications

- [Architecture specification](./docs/specs/architecture.md): Two-agent boundaries, Writer lifecycle decision framework, `.proser/` state model, execution envelope, and invariants.
- [Plan format and role contracts](./docs/specs/plan-format-and-prompts.md): Optional brief conventions, configurable `Taste.md` / surface guides, role contracts, and host integration.
- [Agent guidance](./AGENTS.md): Repository conventions and boundaries for contributors and coding agents.
