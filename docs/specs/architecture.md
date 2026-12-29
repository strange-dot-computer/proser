# Proser Architecture Specification

Status: `draft` (greenfield sandbox; breaking schema, CLI, and MCP changes are accepted before v1.0).

This specification defines the architecture, domain boundaries, state model, Writer lifecycle framework, and execution envelope for **Proser**: a lightweight writing harness parallel to coding harnesses for reader-facing technical product documentation (READMEs, getting-started guides, conceptual guides, tutorials, blog posts, and landing pages).

Boundaries, authority rules, lifecycle rules, and invariants in this document are binding. Internal package layout, helper modules, and local TypeScript types remain implementation choices.

The [direct authoring specification](./v3-direct-authoring.md) defines interactive Pi behavior and `proser lint --fix`. The managed Curator and Writer lifecycle described here continues to govern headless CLI and MCP revision.

## 1. Problem and outcome

Writing reader-facing product documentation inside general-purpose coding agents degrades for three structural reasons:

1. **Coding-harness contamination:** Coding agents load repository rules, git/test workflows, raw implementation context, and reference-style compliance rules (such as STE clause-splitting and safety-qualification density) that pull prose toward defensive disclaimers and low-altitude caveats.
2. **Multi-turn patch rot:** Iterating across several rounds in one chat window piles up reactive negative constraints (`"don't say X"`, `"less stiff"`, `"stop narrating code"`), causing the model to over-correct locally into robotic single-beat sentences.
3. **Rigid-framework control loss:** Heavy multi-stage pipelines that enforce fixed document-plan forms, hide the existing draft from the writer on every pass, and silently auto-rewrite prose behind opaque tool loops strip fine-grained editorial control from the author and waste API quota on duplicate repository research.

Proser addresses all three by operating as a clean-room writing harness built on `pi-ai` with **two primary agents** that have distinct lifecycles and taste profiles:

- A **stateful Curator (Editorial Planner)** primed for editorial judgment (reader, altitude, structure, explicit deferrals) with zero coding-agent prompt scaffolding, able to yield mechanical codebase research back up to the driving coding agent (or run local read-only research when standalone).
- A **managed-lifecycle Writer** primed with a high-taste style guide (`Taste.md` / surface guide), steerable via a forward-looking delta note from the Curator alongside an optional brief, rich background material, peer docs, and the current draft. The Writer can take short follow-up turns (`continue`) for surgical polishes and rotate to a fresh session (`fresh_section` or `fresh_doc`) whenever feedback turns structural, tonal, or circular.

## 2. Target architecture and v0.2 slice

### Enduring architecture

```text
  [Host Coding Agent: agy / Claude Code / Codex]      [Human: CLI / interactive pi]
             ▲                       │                              │
             │ needs_research /      │ verbatim feedback +          │ direct CLI
             │ review findings       │ host-verified facts          │ or session
             │                       ▼                              ▼
  ┌──────────────────────────────────────────────────────────────────────────────┐
  │                        PROSER WRITING HARNESS                                │
  │                                                                              │
  │  Stage 0: Static Output Scanner (deterministic, 0 LLM tokens)                │
  │   └─► checks links, headings, em dashes, configurable banned patterns        │
  │                                                                              │
  │  Agent 1: Curator / Editorial Planner (stateful per doc)                     │
  │   ├─► owns reader, altitude, structure, and optional brief (<doc>.plan.md)   │
  │   ├─► verifies code mechanics via host yield (default), local researcher,    │
  │   │   or direct read-only lookup                                             │
  │   └─► chooses Writer lifecycle (continue | fresh_section | fresh_doc)        │
  │       and passes delta steerPrompt + rich background + peerDocs              │
  │                                                                              │
  │  Agent 2: Writer (managed short-lived session, Taste.md in system prompt)    │
  │   ├─► clean room: no coding-agent prompt, no STE rules                       │
  │   ├─► sees: style guide, optional brief, current doc (when anchored),        │
  │   │   exemplar, peer docs, verified background, Curator steerPrompt          │
  │   ├─► supports follow-up turns (`continue`) and clean resets (`fresh_*`)     │
  │   └─► optional `needs_info` escape hatch; opt-in code-read tools             │
  │                                                                              │
  │  Stage 3: Non-blocking Post-Write Review & Lint Passes                       │
  │   ├─► Harness-Managed Lint Pipeline (Tier 1 static -> Tier 2 fast scan ->    │
  │   │   Tier 3 conditional heavy Moderator; see docs/specs/lint-pipeline.md)   │
  │   ├─► Blind Cold-Reader critic (optional / on demand)                        │
  │   └─► Factual Verifier (on demand or delegated back to host coding agent)    │
  └──────────────────────────────────────────────────────────────────────────────┘
```

### Delivery slice (v0.2)

The v0.2 vertical slice refactors the v0.1 core around the two-agent clean-room harness:

1. **Optional, freeform editorial briefs:** `<doc>.plan.md` is optional and freeform by default. The deterministic plan linter keeps the anti-graveyard invariant always on while making rigid H2/H3/takeaway/frontmatter checks strictly opt-in.
2. **Host-yield & pluggable code exploration:** In `researchMode: "host"`, the Editorial agent can return `mode: "needs_research"` with `researchQuestions` for the host coding agent. Local exploration defaults to read-only Pi and falls back to the built-in `pi-ai` researcher if Pi is unavailable. The [subagent configuration](#subagent-configuration) selects the delegation backend. Delegates return Markdown, and Proser constructs and persists fact cards from their replies.
3. **Interactive Pi TUI extension (`proser pi`):** The extension runs the Editorial agent with a dedicated system prompt and uses Pi's authenticated model registry. `coding_agent` delegates coding, build, test, snippet verification, and git tasks to a separate regular Pi session by default (with Paseo and custom commands as optional backends), while `exploration_agent` uses the read-only exploration path.
4. **Steerable, managed-lifecycle Writer:** Persists the active Writer session (`.proser/state/sessions/<doc-slug>.writer.jsonl`) and session telemetry (`writerTurnCount`, `consecutiveTonalRevisions`, `lastReviewFlags`) in `.proser/state/state.json`. Supports `continue`, `fresh_section`, `fresh_doc` (anchored or clean-slate), human overrides (`--continue`, `--fresh`, `--clean-slate`), rich `background`, `peerDocs`, `steerPrompt`, and opt-in `writer.allowCodeRead`.
5. **Non-blocking review passes and 3rd-party editorial critic:** `runStaticScan` supports configurable `lint.bannedPatterns` on output prose. `critiqueDocument` (`proser critique`) runs a cross-family 3rd-party senior editorial critic (capped at 3 high-leverage findings, blind to Curator chat history and brief). `reviseDocument` returns post-write review findings without silently auto-rewriting `<doc>.md` unless `autoRepair: true` is explicitly requested.
6. **Section-splicer normalization:** `normalizeHeading` strips leading `#` characters so `targetSection` values such as `"## One container, one bucket"` splice in place instead of appending duplicates.

### Future features / Deferred

- Multi-document site-graph validation checking that every deferred topic resolves to substantive coverage in its linked guide.
- Automated runnable snippet verification in isolated sandboxes.

## 3. Domain and responsibility boundaries

### Role matrix

| Role | Lifecycle | Primary responsibility | Allowed inputs / tools | Boundaries |
| :--- | :--- | :--- | :--- | :--- |
| **Host Coding Agent** (external caller) | Caller-owned | Answers mechanical codebase research questions on subscription quota; forwards verbatim user feedback and verified behavioral deltas | Repository codebase, Proser MCP/CLI | Does not overwrite Proser-managed `<doc>.md` prose directly; does not convert user tone notes into prescriptive checklists |
| **Static Scanner** | Stateless (0 tokens) | Extracts repo doc inventory and runs deterministic checks (broken links, duplicate headings, em dashes, `bannedPatterns`) on `<doc>.md` | Local filesystem (read-only) | Zero LLM calls; no file writes |
| **Curator / Editorial Planner** | Stateful per document | Owns editorial judgment (reader, altitude, arc, deferrals), optional `<doc>.plan.md`, research dispatch, and Writer lifecycle choice (`continue` vs. `fresh_*`) | Optional `<doc>.plan.md`, `<doc>.md` (read-only), `.facts.json`, `.verdicts.json`, Writer telemetry, peer doc inventory, `research_code` (when local) | Never edits `<doc>.md` directly; no coding-agent system prompt or STE rules; never appends negative-constraint graveyard sections to plans |
| **Writer** | Managed short-lived session (1 to 3 turns typical) | Renders or polishes `<doc>.md` with strong natural prose craft from `Taste.md` / surface guide | Style guide, optional `<doc>.plan.md`, current `<doc>.md` (when anchored), exemplar, peer docs, Curator `steerPrompt` + `background`; opt-in read-only code tools only when `writer.allowCodeRead: true` | Zero coding-agent prompt scaffolding; zero STE rules; rotates to a fresh session on structural pivots or stacked tonal fixes |
| **Code Researcher** *(optional standalone)* | Ephemeral per question | Answers targeted repo questions when running without a host coding agent | Read-only repo tools (`read_file`, `glob_files`, `grep_files`) | Never edits `<doc>.plan.md` or `<doc>.md` |
| **Blind Cold-Reader** *(optional review)* | Ephemeral per pass | Reads `<doc>.md` cold to spot friction, unearned jargon, disclaimers, or cadence drops | `<doc>.md` ONLY (blind to plan, code, and chat history) | Read-only structured verdicts; never mutates `<doc>.md` |
| **Factual Verifier** *(on-demand review)* | Ephemeral per pass | Revalidates claims, commands, flags, defaults, and links in `<doc>.md` against repo state | `<doc>.md`, `.scan.json`, `.facts.json`, read-only repo tools | Checks truthfulness only; never critiques style or mutates `<doc>.md` |

### Writer lifecycle decision framework

The Curator chooses the Writer lifecycle on each revision using objective session telemetry supplied by the harness (`writerTurnCount`, `consecutiveTonalRevisions`, `lastReviewFlags`, `manualEditSinceLastWrite`), subject to explicit user overrides (`--continue`, `--fresh`, `--clean-slate`):

| Signal / Situation | Directive | Session effect |
| :--- | :--- | :--- |
| Small local polish or first follow-up to a healthy draft | `continue` | Appends `steerPrompt` (plus updated facts/brief delta) to the active Writer session |
| 2+ consecutive negative/tonal corrections (*"less stiff"*, *"drop disclaimer"*, *"too choppy"*) | `fresh_section` or `fresh_doc` | Rotates to a new Writer session so patched sentences do not leave rhythmic scars |
| Structural or altitude pivot (reordering sections, changing reader audience) | `fresh_doc` (`anchored: true` or `false`) | Rotates to a new Writer session; `anchored: true` preserves good phrasing/anchors, `anchored: false` starts clean-slate from brief |
| Review pass flags regression (`cadence-drop`, disclaimer, or unearned jargon) after a recent tweak | `fresh_section` | Spins up a new Writer for the affected H2 with frozen neighbor sections |
| Human manually edited `<doc>.md` since last Proser write | `fresh_doc` (`anchored: true`) or `fresh_section` | Retires stale Writer memory and anchors on the human-edited file on disk |
| Active Writer session exceeds ~3 to 4 turns or requirements reversed mid-stream | `fresh_doc` (`anchored: true`) | Clears noisy conversational baggage while keeping Curator memory intact |

## 4. Authority vs. derived projections

Runtime state lives under `.proser/state/`. Proser writes `.proser/state/.gitignore` to keep runtime files out of Git. Durable configuration, editorial guides, and optional plans live under `.proser/`. Per-document plans can also use paths configured in `.proser/config.json`.

| Artifact | Path | Authority status | Owner |
| :--- | :--- | :--- | :--- |
| **Harness config** | `.proser/config.json` (+ `~/.config/proser/config.json`) | Authoritative configuration | Human / repo |
| **Editorial brief / plan** *(optional)* | `<doc.plan>` (default `.proser/plans/<doc-slug>.plan.md`, or omitted/ephemeral) | Authoritative editorial intent when present | Curator (human-editable) |
| **Target document** | `<doc.target>` (e.g. `README.md`) | Authoritative prose on disk (reconciled on manual edits) | Writer + Human |
| **Curator session log** | `.proser/state/sessions/<doc-slug>.jsonl` | Stateful editorial memory across rounds | Curator |
| **Active Writer session** | `.proser/state/sessions/<doc-slug>.writer.jsonl` | Short-lived session; rotated on `fresh_*` directives | Writer |
| **Workspace state & telemetry** | `.proser/state/state.json` | Authoritative compile hashes and Writer session telemetry | Harness |
| **Scan & fact snapshots** | `.proser/state/facts/<doc-slug>.{scan,facts}.json` | Derived repo evidence | Static Scanner / Researcher / Host |
| **Compiled review rule plan** | `.proser/state/compiled-review-rules.json` | Derived disposable projection (hash-keyed to `REVIEW.md`) | Lint Pipeline |
| **Review verdicts** | `.proser/state/verdicts/<doc-slug>.json` | Derived post-write critique snapshot | Cold-Reader / Verifier |

### Reconciliation rules

- **Plans are optional:** If no plan file exists, the Curator may create one (persisted or ephemeral) or skip writing a plan and drive the Writer directly via `steerPrompt`, `background`, and the existing `<doc>.md`.
- **Direct human edits are preserved:** The harness hashes the last Writer output in `.proser/state/state.json`. If `<doc>.md` changed on disk since the last write, Proser flags `manualEditDetected: true`, passes that signal to the Curator, and retires any stale Writer session so the next pass reads the human-edited file rather than overwriting it from stale memory.

## 5. Execution envelope and failure treatment

### `proser revise` execution sequence

```text
proser revise <doc> --feedback "<verbatim user text>" [--facts "<optional>"]
  1. Acquire per-doc lock (.proser/state/locks/<doc-slug>.lock)
  2. Detect manual edits against lastCompiledHash; load Writer session telemetry
  3. Run Static Scanner (0 tokens: doc inventory, links, headings, em dashes, bannedPatterns)
  4. Invoke Curator / Editorial Planner (stateful session)
       4a. In `researchMode: "host"`, local `research_code` is withheld; Curator returns
           `mode: "needs_research"` with `researchQuestions` if mechanical repo facts are needed
       4b. In `researchMode: "local" | "auto"`, Curator may call `research_code(question)`
       4c. Curator optionally writes/updates `<doc>.plan.md` (freeform; anti-graveyard lint only by default)
       4d. Curator emits CompileDirective:
           { mode: "continue" | "fresh_doc" | "fresh_section" | "none" | "needs_research",
             anchored?, targetSection?, steerPrompt?, background?, peerDocs?,
             researchQuestions?, questions?, summary? }
  5. If mode is "none" or "needs_research":
       release lock and return directive, planDiff, researchQuestions, and openQuestions without touching <doc>.md
  6. Apply any caller lifecycle override (--continue | --fresh | --clean-slate) and invoke Writer:
       6a. `continue` (when an active Writer session exists and no manual edit occurred):
           append follow-up message to `.proser/state/sessions/<doc-slug>.writer.jsonl`
       6b. `fresh_doc` / `fresh_section`:
           rotate to a new Writer session with style guide, optional brief, steerPrompt,
           background, peerDocs, exemplar, and existing doc (when anchored) or frozen neighbors
       6c. If Writer returns `proser-needs-info`, route gaps once to Curator (which may answer,
           call `research_code`, or yield `needs_research` / `openQuestions` without modifying <doc>.md)
       6d. Atomically write `<doc>.md` and update `.proser/state/state.json` telemetry
  7. Run post-write checks:
       7a. Deterministic Static Scanner on updated `<doc>.md` (always on, 0 tokens)
       7b. Optional Blind Cold-Reader / Factual Verifier per config/flags
       7c. Non-blocking by default: surface review findings without auto-rewriting `<doc>.md`
           (bounded 1-cycle factual auto-repair runs only when `autoRepair: true` is opted in)
  8. Release lock and return structured summary
```

### Failure and edge-case treatment

| Failure or edge case | Treatment |
| :--- | :--- |
| Concurrent `proser` call on the same document | Reject immediately with `DocLockError`; never interleave writes |
| Missing provider or model configuration | Throw `MissingModelConfigError` before making any LLM call |
| Curator requests `continue` when no Writer session exists or after a manual edit | Automatically upgrade to `fresh_doc` (`anchored: true`) so the Writer sees the current file on disk |
| Curator needs repo facts in `researchMode: "host"` | Return `mode: "needs_research"` with `researchQuestions` without touching `<doc>.md`; host coding agent answers and re-invokes with `verified_facts` |
| Writer flags blocking `proser-needs-info` | Leave `<doc>.md` untouched; route gaps to Curator once; if unresolved, return `researchQuestions` / `openQuestions` |
| Post-write review flags banned patterns, cold-read friction, or stale claims | Record in `postScan.lintIssues` and `.proser/state/verdicts/<doc-slug>.json`; return cleanly for human/Curator follow-up without silent rewrite |

## 6. Provider and configuration model

Proser delegates LLM transport and OAuth/API-key auth to `@earendil-works/pi-ai` and never hardcodes a model vendor or default model. Users configure `defaults` or per-role `provider`/`model`/`reasoning` (including `roles.lintScanner` and `roles.lintModerator`, detailed in [Lint Pipeline Specification](./lint-pipeline.md)) in `.proser/config.json` or `~/.config/proser/config.json`, or supply them at call time.

> [!NOTE]
> Offline evaluations across 31 documentation drafts indicated that the **Gemini model family (`gemini-helium` and above)** performed strongest on linguistic and prose-taste lints (distal demonstratives, heading parallelism, subtle phrasing checks). While Proser stays vendor-agnostic in code, configuring a Gemini Helium-class or higher model for `roles.lintScanner` (and a frontier model for `roles.lintModerator` / `roles.critic`) is the recommended starting point.

Indicative `.proser/config.json`:

```json
{
  "defaults": {
    "provider": "vercel-ai-gateway",
    "model": "google/gemini-4-neon"
  },
  "researchMode": "host",
  "review": {
    "coldReader": false,
    "verifier": false,
    "autoRepair": false
  },
  "writer": {
    "allowCodeRead": false,
    "maxSessionTurns": 3
  },
  "guides": {
    "surfaces": {
      "readme": "~/.gemini/antigravity-cli/skills/writing-product-docs/SKILL.md"
    }
  },
  "lint": {
    "forbidEmDash": true,
    "bannedPatterns": [
      "This example disables authentication",
      "for a trusted network"
    ]
  },
  "docs": {
    "readme": {
      "target": "README.md",
      "surface": "readme",
      "plan": ".proser/plans/readme.plan.md",
      "peerDocs": ["docs/getting-started.md", "docs/deployment.md"]
    }
  }
}
```

### Subagent configuration

The `subagents` block supplies shared defaults for `coding_agent` and `exploration_agent`, including local exploration invoked by the Curator or Writer. Supported fields are `type`, `provider`, `model`, `thinking`, `command`, `mode`, `workspace`, `host`, and `waitTimeout`. Each role inherits the shared fields and can override individual values under `subagents.coding` or `subagents.exploration`.

Proser merges configuration from the XDG Proser directory, `~/.proser/`, and the repository's `.proser/` directory, in that order. Later files override earlier values at each level of `subagents`. Proser resolves role-specific fields against the shared defaults after merging the files. A configured command array replaces the previous array.

| Backend | Delegation behavior |
| :--- | :--- |
| `pi` | Starts a standalone Pi session. Exploration uses read-only tools and can fall back to the built-in researcher if the Pi executable is missing. |
| `pi-ai` | Selects the built-in researcher for exploration. A shared `pi-ai` type leaves coding on Pi unless `subagents.coding.type` selects another backend. |
| `paseo` | Uses Paseo. The target can supply `mode`, `workspace`, `host`, and `waitTimeout`. |
| `command` | Runs the configured argument array. A command array also selects this backend when the target has no explicit type. |

Pi is the default when no backend or command is configured. Setting `PROSER_ENABLE_PASEO=1` or `PROSER_ENABLE_PASEO=true` forces the Paseo backend and preserves the resolved target's other fields. `proser pi --paseo` applies the same override for the interactive session.

## 7. Core invariants

1. **Clean writing context:** Neither the Curator nor the Writer loads coding-agent system prompts or STE reference compliance rules.
2. **Headless publication ownership.** The Writer publishes target prose in headless revision. Interactive Editorial writes target Markdown through Pi’s native editing tools.
3. **Managed Writer rotation:** A Writer session may accept follow-up turns (`continue`) for local polish, but rotates to a fresh session on manual edits, structural/altitude pivots, stacked tonal corrections, or explicit `--fresh` overrides.
4. **No negative-constraint plan graveyards:** When a plan file is used, reactive history logs (`## Feedback history`, `## Rules to avoid`) are rejected deterministically.
5. **Review visibility.** Headless review reports findings. Interactive native writes return scoped automatic fixes, unresolved blocking findings, and advisory hints in the tool result.
6. **Host-first research economics:** When driven by a coding agent (`researchMode: "host"`), Proser yields mechanical codebase lookups up to the host instead of duplicating repo exploration on separate API quota.
7. **Backend agnosticism:** Zero hardcoded provider or model defaults; works across reasoning and non-reasoning models supported by `pi-ai`.

## 8. Alternatives considered

| Alternative | Decision | Structural reason |
| :--- | :--- | :--- |
| Mandatory 6-section `.plan.md` schema with strict linter defaults | **Rejected (made opt-in)** | Forces bureaucratic template compliance on READMEs, blog posts, and landing pages while failing to prevent prose drift |
| Always-amnesiac single-turn Writer that never sees `<doc>.md` on full compiles | **Rejected** | Wipes phrasing the author already likes during small polishes and increases latency/token cost on trivial edits |
| Unbounded single-session Writer (never rotating) | **Rejected** | Reproduces multi-turn patch rot and staccato over-correction after 2+ consecutive tonal fixes |
| Always-on internal Code Researcher + Factual Verifier + silent auto-repair | **Rejected (made opt-in / host-yieldable)** | Duplicates repo context the driving coding agent already has on cheaper subscription quota and mutates prose without author visibility |


### Interactive direct authoring

Editorial applies prose changes through native `edit` and `write`. Proser reviews the written Markdown before returning the tool result and can apply bounded fixes for deterministic and moderated blocking findings. Edit patch metadata scopes review where available. The reviewer uses the full wording of `REVIEW.md` rules and preserves exact text dictated by the author.

`explore_wording` saves ranked options under `.proser/state/explorations/`. `draft_alternatives` saves candidates under `.proser/state/runs/` for explicit selection or blind comparison with `proser compare`. The document stays as written until Editorial applies a native edit or calls `select_draft`.

Manual edits and accepted comparison picks yield pending before/after pairs. The author approves durable capture into `.proser/exemplars/<surface>.md` or its global counterpart. Editorial receives a contextual selection of these examples each turn. Orientation guides remain author-owned prose.
