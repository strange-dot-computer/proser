# Proser

A writing harness for technical product documentation, READMEs, and developer guides. Proser separates document planning, codebase verification, and zero-context prose drafting so iterative feedback improves a document instead of degrading it.

```text
  Host agent (agy / Claude Code / Codex) or interactive pi session
                           │
                           ▼  verbatim user feedback + optional facts
             ┌───────────────────────────┐
             │  Editorial Planner        │◄──── Read-only Code Researcher
             │  (moderates .plan.md)     │◄──── Static Repo Scanner (0 tokens)
             └─────────────┬─────────────┘
                           │  clean <doc>.plan.md
                           ▼  (no chat history, no src/ tools)
             ┌───────────────────────────┐
             │  Zero-Context Writer      │────► <doc>.md
             │  (low-reasoning compiler) │
             └─────────────┬─────────────┘
                           │
                           ▼  structured verdicts back to Planner
               Factual Verifier + Blind Cold-Reader
```

## Why a dedicated writing harness

Coding agents accumulate conversation history, implementation internals, and reactive patches as you iterate on a document. Over several rounds, feedback stacks into contradictory micro-rules and the prose turns defensive, literal, and staccato.

Proser breaks that loop with three structural boundaries:

- **Plan as source of truth:** Feedback updates a compact, file-backed document plan (`<doc>.plan.md`) that tracks reader persona, assumed baseline, section Core Takeaways, Preserved anchors, and explicit Deferrals. The Planner reconciles feedback in place rather than appending patch rules.
- **Zero-context compilation:** The Writer compiles `<doc>.md` in a fresh run from `<doc>.plan.md` and a lean positive style guide. It has no chat history, no source-code tools, and no coding-agent system prompt.
- **Pluggable backends with per-role reasoning budgets:** Built on `pi-ai`, Proser supports ChatGPT/Codex OAuth subscriptions (`openai-codex`), standard provider API keys, and local endpoints. Code research runs at higher reasoning; prose drafting and cold-reading run at low or zero reasoning so models stop over-hedging and write clearly.

## Surfaces

Proser exposes the same file-backed `.proser/` workspace through three surfaces:

- **MCP server:** Lets any host coding agent (`agy`, Claude Code, Codex, Paseo agents) forward raw user feedback into `proser_revise` without leaving the development session.
- **CLI:** Runs `proser scan`, `proser plan`, `proser compile`, `proser verify`, and `proser cold-read` locally or in CI.
- **Interactive `pi` session:** Attaches directly to a document's Planner session tree (`/tree`, `/fork`) for hands-on editorial collaboration.

## Architecture and specifications

- [Architecture specification](./docs/specs/architecture.md): Domain boundaries, `.proser/` state model, execution envelope, invariants, backend routing, and host integration surfaces.
- [Plan format and role contracts](./docs/specs/plan-format-and-prompts.md): `<doc>.plan.md` schema, anti-leakage rules, and input/tool/output contracts for each role.
- [Agent guidance](./AGENTS.md): Repository conventions and invariants for contributors and coding agents.
