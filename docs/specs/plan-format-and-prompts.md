# Plan Format and Role Contracts Specification

Status: `draft`.

This specification defines the `<doc>.plan.md` contract and the exact input, tool, and output boundaries for Proser's five roles. It complements [Architecture specification](./architecture.md).

## 1. The `<doc>.plan.md` contract

`<doc>.plan.md` is the sole editorial bridge between the stateful Editorial Planner and the stateless Zero-Context Writer. Its structure must preserve editorial precision while preventing plan artifacts from leaking verbatim into public prose.

### Required schema

```markdown
---
doc: README.md
surface: readme | guide | quickstart | tutorial | landing | release
target_length: concise | standard | deep
---

# <Document Title> (Plan)

## Reader and job
- **Target reader:** <who is arriving cold and what decision or task they have>
- **Assumed baseline (internal scoping only):** <what the author can assume without explaining; never printed as a prerequisite banner>
- **Page job:** <the single primary outcome this page owns>

## Opening beat
- **Lead capability or problem:** <what the reader cares about first, before implementation or deployment mechanics>
- **Primary payoff:** <why this approach is simpler, faster, or cleaner than alternatives>

## Narrative arc and Core Takeaways

### <Topic noun phrase, not an imperative command>
- **Reader question:** <what the reader asks at this point in the page>
- **Core takeaways:**
  - <Domain-general insight, capability, or mental model>
  - <1 to 4 points max per section; split or defer if crowded>
- **Proof artifact:** <verified minimal snippet, command, or table reference from facts>
- **Boundary / handoff:** <where deeper setup or edge cases link out>

## Explicit Deferrals (do not include on this page)
- <Topic or edge case> -> <target doc link or "out of scope">

## Preserved anchors (optional)
- <Verbatim/pinned elements such as logo HTML, legal/trademark footers, or required proof snippets that survive revisions unless explicitly removed>

## Voice and register notes
- <1 to 3 positive descriptors of target voice, e.g., "Peer engineer: calm, concrete, trusting self-evident flags">

## Verified facts and snippets
- <Concise user-facing facts and exact runnable snippets with source provenance, e.g. `src/server.ts`, `package.json`>
```

### Configurable guides and lint rules

The schema above is Proser's built-in default plan guide. Repositories or users can customize editorial methodology without changing engine code via `.proser/config.json` (or `~/.config/proser/config.json`):

- `guides.plan`: Path to a custom `PLANS.md` (skill-style markdown) replacing the built-in plan structure guide for the Editorial Planner. When set, default section-schema lint checks relax automatically unless explicitly enabled under `lint`.
- `guides.surfaces.<surface>`: Path to a markdown style guide for any built-in or custom surface (`readme`, `guide`, `quickstart`, `tutorial`, `landing`, `release`, or custom types such as `adr` or `blog`), injected into the Zero-Context Writer.
- `guides.planner` and `guides.coldReader`: Optional markdown guidance files for moderation or cold-reading rubrics.
- `lint`: Optional deterministic lint overrides (`requireFrontmatter`, `requireDefaultSections`, `forbidImperativeHeadings`, `requireCoreTakeaways`, `maxTakeawaysPerSection`, `forbidEmDash`, `maxPlanLines`). Negative-constraint feedback graveyards remain forbidden as an always-on harness invariant.

### Plan hygiene invariants (enforced by Planner and deterministic lint)

1. **No imperative section headings:** Headings under `## Narrative arc and Core Takeaways` must be topic noun phrases or natural gerunds (`Drop-in buf compatibility`, `One container, one bucket`), never imperative commands (`Configure the container`, `Derive new statements`). This prevents writers (especially lower-reasoning models) from copying plan headings verbatim into bossy public H2s.
2. **Core Takeaways are insights, not sentences or example plots:** Record domain-general takeaways rather than pre-baked prose sentences or character narrations (`Alice`, `Bob`).
3. **No negative-constraint graveyards:** Never create sections such as `## Feedback history`, `## Adjustments`, or `## Rules to avoid`. Absorb reactive user feedback by editing `## Explicit Deferrals`, `## Opening beat`, or `## Voice and register notes` in place.
4. **Core-Takeaway budget:** Target 1 to 4 Core Takeaways per section and keep the full plan compact (under ~120 lines for a README or single guide). When a section overflows, split the section or move secondary details to `## Explicit Deferrals`.
5. **User-facing facts only:** Translate source-code findings into observable behavior and exact public identifiers. Never paste compiler internals, internal file layouts, or implementation-detail checklists into `## Verified facts and snippets`.

## 2. Role contracts

### Role 0: Static Scanner (deterministic, 0 LLM tokens)

- **Inputs:** Target repo root, `.proser/config.json`, target `<doc>.md` (if it exists).
- **Outputs:** `.proser/facts/<doc-slug>.scan.json` containing:
  - Current git HEAD SHA and dirty status.
  - Package metadata (`package.json` name, description, exports, bin commands, engines) where present.
  - Inventory of existing markdown docs (`docs/**/*.md`, `README.md`) and heading anchors for link validation.
  - Deterministic lint results on current `<doc>.md` (broken relative links, Unicode `U+2014` em dashes, duplicate headings).

### Role 1: Code Researcher (read-only repo agent)

- **Trigger:** Invoked on demand by the Editorial Planner via `research_code(question)` or during `proser init`.
- **Allowed tools:** Read-only file inspection (`read`, `glob`, `grep`), optional safe read-only CLI inspection (e.g. `--help`).
- **Forbidden tools:** File writes, git mutations, builds, network calls.
- **Output contract:** Structured JSON fact card appended/updated in `.proser/facts/<doc-slug>.facts.json`:
  ```json
  {
    "id": "auth-mode-none",
    "question": "Does the container start cleanly with AUTH_MODE=none?",
    "answer": "Setting AUTH_MODE=none starts the server without TOKENS. Default AUTH_MODE is static, which requires TOKENS.",
    "userFacingSnippet": "docker run -p 8080:8080 -e AUTH_MODE=none ...",
    "provenance": ["src/server.ts", "src/auth.ts"],
    "commitSha": "<head-sha>"
  }
  ```
- **Prompt rule:** Report observable public behavior, exact flag/env names, defaults, and minimal runnable snippets. Strip internal architecture or compiler terminology unless explicitly requested.

### Role 2: Editorial Planner (stateful moderator)

- **Session lifecycle:** One persistent JSONL session per document (`.proser/sessions/<doc-slug>.jsonl`), resumable across turns and rebuildable from `<doc>.plan.md`.
- **Allowed tools:** `read_plan`, `write_plan` (restricted to `.proser/plans/<doc-slug>.plan.md`), `read_doc` (read-only view of `<doc>.md`), `read_facts`, `read_verdicts`, `research_code(question)`.
- **Forbidden tools:** Any write tool targeting `<doc>.md`, direct `src/` reads (must go through `research_code` to keep Planner context clean).
- **Core moderation duties:**
  1. Treat incoming user words as the primary editorial signal; separate the underlying editorial desire from reactive symptom phrasing.
  2. Reconcile contradictions against existing `<doc>.plan.md` in place.
  3. Push back (return `mode: "none"` with a concise tradeoff question) only when feedback creates a real strategic contradiction (for example, demanding both a 30-second README scan and an exhaustive local-TLS tutorial on the front page).
  4. Select the compile directive:
     - `mode: "full"` for initial drafts, structural re-ordering, or global tonal drift.
     - `mode: "section"` with `targetSection` when feedback affects one section and surrounding prose is already strong.
     - `mode: "none"` when awaiting a human scope decision.

### Role 3: Zero-Context Writer (stateless prose compiler)

- **Session lifecycle:** Ephemeral single-turn completion. Destroyed immediately after writing `<doc>.md`.
- **Allowed tools:** None (pure text/structured output written by the harness to `<doc>.md`).
- **Inputs:**
  1. Lean positive prose-craft system prompt (~35 to 50 lines derived from `writing-product-docs`, tailored to the document's `surface`).
  2. Current `<doc>.plan.md`.
  3. Optional single voice exemplar (short excerpt establishing tone, never a catalog of Poor/Fixed templates).
  4. In `section` mode only: frozen surrounding sections of `<doc>.md` marked read-only for transition and voice continuity, plus the target section heading to synthesize fresh.
- **Forbidden inputs:** Planner conversation transcript, raw user feedback history, previous failed drafts of the target section, repository source files, coding-agent instructions, STE reference rules.
- **Missing-information escape hatch:** If the plan lacks critical facts, links, or snippets needed to write accurate prose without guessing, the Writer outputs a fenced `proser-needs-info` JSON block instead of writing `<doc>.md`. The harness routes those blocking gaps back to the Editorial Planner for 1 bounded resolution cycle (calling `research_code` or surfacing `openQuestions` to the user) before retrying. Non-blocking suggestions may be appended in a trailing `<!-- proser:gaps [...] -->` comment, which the harness strips before writing `<doc>.md`.
- **Reasoning effort:** Default `low` (or `none` where supported) so the model renders fluid, connected prose without over-hedging.

### Role 4a: Factual Verifier (code-grounded revalidator)

- **Trigger:** Runs after compilation (stateless fresh context).
- **Inputs:** Rendered `<doc>.md`, `.proser/facts/<doc-slug>.scan.json`, `.proser/facts/<doc-slug>.facts.json`, read-only repo tools.
- **Output contract:** JSON array of categorical verdicts written to `.proser/verdicts/<doc-slug>.json`:
  - `verified`: Claim, command, or link confirmed against repo.
  - `stale`: Contradicts current code, exports, defaults, or paths (includes exact discrepancy and source anchor).
  - `unshipped`: Implies behavior not present in the codebase.
  - `broken-link`: Relative link or anchor does not resolve.
  - `uncertain`: Cannot confirm statically; needs human check.
- **Constraint:** Never critique style, tone, or omitted edge cases that are intentionally absent from `<doc>.md`. Check only whether what is *stated* is truthful.

### Role 4b: Blind Cold-Reader Critic (plan-blind, code-blind)

- **Trigger:** Runs after compilation or via `proser cold-read <doc>` (stateless fresh context).
- **Inputs:** Rendered `<doc>.md` ONLY.
- **Reasoning effort:** Default `low` so the critic does not silently infer missing context the way a high-reasoning model does.
- **Output contract:** Compact JSON findings appended to `.proser/verdicts/<doc-slug>.json`:
  - `blocking-friction`: A cold reader cannot tell what the product does, how a snippet fits, or where to go next.
  - `unearned-jargon`: Internal or undefined terminology introduced before its payoff.
  - `cadence-drop`: Robotic single-beat axiom stacking, code-line-by-line narration, or stacked disclaimers.
  - `ok`: Passes cold-reader scan.

## 3. Host integration contract (MCP and Coordinator Skill)

To allow a host coding agent (`agy`, Claude Code, Codex) to drive Proser without degrading prose:

- **MCP tools:**
  - `proser_status(doc?)`: Returns active plans, compile hashes, and latest verdicts.
  - `proser_revise(doc, raw_user_feedback, verified_facts?, mode?)`: Runs the full `revise` envelope and returns `{ planDiff, docDiff, verdicts, openQuestions }`.
  - `proser_plan(doc, raw_user_feedback, verified_facts?)`: Updates `<doc>.plan.md` without compiling yet.
  - `proser_compile(doc, mode?, targetSection?)`: Runs the Zero-Context Writer from the current `<doc>.plan.md`.
  - `proser_verify(doc)` and `proser_cold_read(doc)`: Runs independent revalidation passes on demand.
- **Host Coordinator Skill rule:** When the user gives feedback on a Proser-managed document, the host agent passes the user's verbatim words in `raw_user_feedback` (using `[...]` only to omit unrelated harness/git chatter), supplies verified high-level behavioral changes in `verified_facts` when code changed, and lets Proser write `<doc>.md`.
