# Proser v0.3 Architecture Specification: Direct Authoring, Exemplar Learning, and Automatic Rule Fixing

Status: `approved` (greenfield sandbox; breaking schema, tool, CLI, and MCP changes are accepted before v1.0).

This specification defines the v0.3 redesign of Proser around four architectural shifts: direct prose authoring by the Editorial agent, an automatic post-write review-and-fix loop inside the edit/write tool call driven by uncompressed explicit rules, a human-sourced before/after exemplar library with contextual retrieval, and prose-only orientation guides.

Boundaries, authority rules, lifecycle sequencing, and invariants in this document are binding. Internal file layout, helper splits, and local TypeScript DTO shapes remain implementation choices.

## 1. Outcome and current-state problem

In the v0.2 interactive harness (`src/pi/extension.ts`, `src/pi/intent-guard.ts`), Proser enforces a heavyweight multi-stage drafting pipeline on every documentation edit:

1. **Blocked main-agent agency:** `createToolCallIntentGuard` (`src/pi/intent-guard.ts`) blocks native `edit` and `write` on target documentation files and applies a classifier-driven diversification nudge to `patch_doc` and `assemble_draft`. When the Editorial agent and the author reach strong alignment in conversation, the agent still has to compress its intent into a `draft_doc` direction prompt and hand execution to sub-writers and a pairwise rubric judge, which frequently re-introduces unwanted phrasing or overwrites aligned voice.
2. **Rule compression collapse:** Summarizing or distilling explicit `REVIEW.md` rules into abstract prose strips the concrete triggers and examples that neural scanners depend on (for example, collapsing explicit distal demonstrative examples into generic "stiff back-references" drops recall). Meanwhile, `runLintPipelineWithScan` (`src/roles/lint-pipeline.ts`) emits advisory warnings after publication without handing clear rule violations directly to a fixer pass.
3. **Over-authoritative agent-minted rules:** The alignment observer (`src/roles/taste-observer.ts`) and shadow rubric (`src/workspace/shadow-rubric.ts`) synthesize one-off session remarks into reusable rules and promote them into `TASTE.md` or `surfaces/<surface>.md`. Promoting context-dependent editorial choices as durable guide rules causes over-triggering across unrelated pages and turns orientation guides into rigid checklists.
4. **Overlapping review and rubric machinery:** Running multi-candidate drafting, 4-pillar integer scoring, slop triage, shadow-rubric injection, post-draft linting, and post-patch seam review in parallel creates local micro-patching loops and hides which feedback mechanism actually helped.

The v0.3 redesign gives the Editorial agent direct write authority over target documents, runs explicit rule enforcement and scoped auto-fixing directly inside the `edit`/`write` `tool_result` boundary, replaces micro-rule promotion with a human-verified before/after exemplar library, and keeps multi-candidate diversification as an opt-in helper.

### Delivery-graph position

- **Updates and supersedes portions of:** `docs/specs/architecture.md` (interactive Editorial write boundary, Shadow Rubric promotion, and mandatory multi-candidate drafting).
- **Builds on:** `docs/specs/lint-pipeline.md` (Tier 1 static scanning, Tier 2 focused scanning, Tier 3 moderation, and `isQuoteGroundedInDoc`), `.proser/state/snapshots/` manual diff capture (`src/workspace/shadow-rubric.ts`), and `proser compare` (`src/workspace/human-review.ts`).
- **Splits out:** Follow-up parity refactor for headless `proser revise` (`src/engine/revise.ts`) and MCP revision tools.
- **Independent of:** Multi-document site-graph validation and sandboxed runnable snippet verification.

## 2. Target architecture and initial slice

### Enduring architecture

```text
  Durable author-owned context (.proser/ + global ~/.proser/)
  ┌──────────────────────────┐  ┌──────────────────────────────┐  ┌──────────────────────────────┐
  │ Orientation prose        │  │ Before/after exemplars       │  │ Uncompressed explicit rules  │
  │ PRODUCT.md, TASTE.md,    │  │ .proser/exemplars/<surf>.md  │  │ REVIEW.md + config lint.*    │
  │ surfaces/<surface>.md    │  │ (human edits & accepted      │  │ (literal triggers/examples;  │
  │ (prose only; no agent-   │  │  picks; top-k retrieved)     │  │  reviewer/fixer only)        │
  │  promoted rules/rubrics) │  └──────────────┬───────────────┘  └──────────────┬───────────────┘
  └─────────────┬────────────┘                 │                                 │
                └──────────────┬───────────────┘                                 │
                               ▼                                                 │
                   ┌────────────────────────────────────────────┐                │
                   │ Main Editorial Agent (Pi interactive)      │                │
                   │ - Grounded via exploration_agent           │                │
                   │ - Owns direct edit/write to target docs    │                │
                   │ - Opt-in helpers: explore_wording,         │                │
                   │   draft_alternatives, critique_doc,        │                │
                   │   consult_coach, proser compare            │                │
                   └─────────────────────┬──────────────────────┘                │
                                         │ native edit (batched) / write         │
                                         ▼                                       │
                   ┌────────────────────────────────────────────┐                │
                   │ Post-Write Review & Fix (`tool_result` in  │◄───────────────┘
                   │ Pi; `proser lint --fix` in CLI)            │
                   │ 1. Tier 1 deterministic + Tier 2/3 REVIEW  │
                   │    lint scoped to edit patch (or full write)│
                   │ 2. Scoped Fixer auto-applies Tier 1 &      │
                   │    blocking REVIEW.md fixes (bounded)      │
                   │ 3. Re-verify + update last snapshot hash   │
                   │ 4. Append auto-fix summary + advisory      │
                   │    hints directly into the tool result     │
                   └────────────────────────────────────────────┘
```

### Initial implementation slice

The initial v0.3 slice delivers all four architectural shifts end-to-end for Pi interactive mode and CLI linting:

1. **Direct authoring and guard simplification:** Permit native `edit` and `write` on target documentation files in `src/pi/intent-guard.ts`; remove `patch_doc` and `assemble_draft` tools and their classifier diversification nudge; keep hard blocks on `.proser/state/**` and shell-redirect prose writes, and keep the soft `coding_agent` nudge for mutating git/code shell commands.
2. **In-call post-write review-and-fix loop:** Implement `reviewAndFixDocument` (built on `runLintPipelineWithScan` plus a scoped Fixer pass) and wire it into Pi's `tool_result` hook for native `edit` and `write` on target Markdown documents, plus `proser lint --fix` in `src/cli.ts`. Auto-fix Tier 1 deterministic issues and `blocking` `REVIEW.md` findings; return a concise auto-fix summary and any `advisory` hints directly inside the `edit`/`write` tool result. Preserve uncompressed `REVIEW.md` rules across compilation and `audit_guides`.
3. **Before/after exemplar library and contextual retrieval:** Introduce `.proser/exemplars/<surface>.md` (layered with `~/.proser/exemplars/<surface>.md`), structured capture from manual IDE diffs and explicitly accepted rewrites (`capture_exemplar` tool and `/proser-exemplar` command), and lightweight contextual top-k retrieval injected into the Editorial agent's turn context and diversification helpers.
4. **Orientation prose protection and opt-in diversification:** Retire automatic Shadow Rubric rule creation and promotion into `TASTE.md` or `surfaces/*.md`; convert manual-edit observation into an exemplar-capture offer; reframe multi-candidate generation as an opt-in `draft_alternatives` tool (preserving `explore_wording`, `critique_doc`, `consult_coach`, and `proser compare` as non-mandatory helpers where Editorial retains final write authority).

### Future features / Deferred

- Refactoring headless `proser revise` (`src/engine/revise.ts`) and MCP revision tools for v0.3 parity (tracked as a follow-up slice).
- Embedding-based semantic exemplar retrieval when a surface exemplar library exceeds ~30 entries (initial slice uses surface filtering plus token/heading overlap).
- Historical Git commit exemplar extraction via CLI (`proser exemplar import-git`).
- Per-rule auto-fix opt-out flags in `REVIEW.md`.

## 3. Domain and responsibility boundaries

### Guide and artifact separation

| Layer | Files | Purpose | Writer / Editorial sees it? | Reviewer / Fixer sees it? | Agent auto-promotion allowed? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Orientation prose** | `PRODUCT.md`, `TASTE.md`, `surfaces/<surface>.md`, `EDITORIAL.md`, `PLANS.md` | Product truth, audience posture, voice orientation, priority hierarchy | Yes | `TASTE.md` and `PRODUCT.md` for moderation/terminology grounding | No (human-edited, or explicit human-approved rewrite via `audit_guides` / `edit`) |
| **Before/after exemplars** | `.proser/exemplars/<surface>.md` (+ global `~/.proser/exemplars/<surface>.md`) | Implicit micro-style, cadence, transitions, and concrete phrasing taste | Yes (top-k contextually retrieved per turn/doc) | Optional (for tone calibration during moderation/fixing) | Only from human edits or explicitly accepted rewrites, with human approval |
| **Explicit rules** | `.proser/REVIEW.md` (+ global `REVIEW.md`) + `.proser/config.json` `lint.*` | Enforceable defects, terminology checks, banned patterns, phrasing triggers | No (kept out of drafting prompt to avoid checklist lock-up) | Yes (uncompressed rules + deterministic checks) | No automatic synthesis; human-edited or explicitly requested additions only |

### Component responsibilities

| Component | Primary responsibility | Boundaries |
| :--- | :--- | :--- |
| **Main Editorial Agent** | Converses with the author, grounds technical facts via `exploration_agent`, owns document structure and prose, and edits target docs directly via native `edit` (batched per file) and `write`. | Never writes `.proser/state/**`. Does not receive `REVIEW.md` checklists in its drafting system prompt. Invokes `explore_wording` or `draft_alternatives` only when exploring angles or requested. |
| **Intent Guard** (`src/pi/intent-guard.ts`) | Protects `.proser/state/**`, blocks accidental shell prose redirections, and softly nudges mutating code/git bash commands toward `coding_agent`. | Never blocks native `edit`/`write` on target Markdown documents. Never runs diversification classification on inline prose edits. |
| **Post-Write Review & Fix Engine** (`tool_result` hook / `proser lint --fix`) | Intercepts successful native `edit`/`write` on target Markdown files, runs Tier 1 deterministic checks + uncompressed `REVIEW.md` Tier 2/3 lint (scoped to `EditToolDetails.patch` on `edit`, full document on `write`), auto-fixes Tier 1 and `blocking` findings via a scoped Fixer, updates `.proser/state/snapshots/`, and appends the auto-fix summary plus any `advisory` hints directly into the tool result. | Never auto-fixes `advisory` findings. Never alters code fences (unless a rule targets code comments), frontmatter facts, or spans matching verbatim user-dictated text. Bounded to at most 1 auto-fix pass by default (hard max 2). |
| **Exemplar Store & Retriever** | Parses, validates, appends, and retrieves human-verified before/after pairs from `.proser/exemplars/<surface>.md` and global `~/.proser/exemplars/<surface>.md`. | Rejects entries without both `Before` and `After` passages or without valid provenance (`human_edit`, `accepted_compare`, `accepted_rewrite`). Never injects more than `maxRetrieved` (default `3`) exemplars into a prompt. |
| **Diversification Helpers** (`explore_wording`, `draft_alternatives`, `proser compare`) | Generate independent/cold phrasing or section alternatives on demand and persist them under `.proser/state/runs/` or `.proser/state/explorations/`. | Read-only with respect to the target document by default: return ranked/blind options and leave final disk publication to the Editorial agent via native `edit`/`write` (or explicit `select_draft` when picking a saved run candidate). |
| **Cold Editorial Critic** (`critique_doc`) & **Coach** (`consult_coach`) | On-demand fresh-eyes review of altitude, argument structure, or reader friction (preferring a cross-family model when configured). | Read-only; never auto-mutates target prose and never auto-promotes rules into guides. |

### Cross-domain isolation

```text
Main Editorial turn                 Pi Extension Boundary                Review & Fix Engine
  native edit(edits[]) / write ---> Pi applies edit on disk
                                    tool_result (edit | write) --------> reviewAndFixDocument(doc, patch?)
                                                                           |-- Tier 1 static scan
                                                                           |-- Tier 2/3 uncompressed REVIEW.md
                                                                           |-- Scoped Fixer (Tier 1 + blocking only)
                                                                           |-- Re-scan + update snapshot hash
                                    <-- autoFixSummary + advisoryHints --
  receives enriched tool_result <-- appends summary & advisory hints
  decides whether to tweak
  advisory items before replying
```

## 4. Authority vs. derived projections

| Artifact | Path | Authority status | Owner |
| :--- | :--- | :--- | :--- |
| **Orientation guides** | `.proser/{PRODUCT,TASTE,EDITORIAL,PLANS}.md`, `.proser/surfaces/<surface>.md` | Authoritative durable context | Human |
| **Before/after exemplar library** | `.proser/exemplars/<surface>.md` (+ `~/.proser/exemplars/<surface>.md`) | Authoritative human taste examples | Human (captured with approval) |
| **Explicit review rules** | `.proser/REVIEW.md` (+ global `REVIEW.md`) | Authoritative enforceable rulebook (uncompressed) | Human |
| **Target documents** | `<doc.target>` | Authoritative prose on disk | Editorial Agent + Human + Scoped Fixer |
| **Compiled review rule cache** | `.proser/state/compiled-review-rules.json` | Derived disposable projection (SHA-256 keyed to `REVIEW.md`) | Lint Pipeline |
| **Last-agent snapshot** | `.proser/state/snapshots/<doc-slug>.last.md` | Authoritative baseline for detecting manual human IDE edits | Harness (updated after every agent/fixer write) |
| **Workspace state** | `.proser/state/state.json` | Authoritative hashes and per-doc telemetry | Harness |
| **Pending exemplar candidates** | `.proser/state/pending-exemplars.json` | Ephemeral extracted before/after hunks awaiting user confirm/dismiss | Harness |

### Exemplar file format and retrieval semantics

Each `.proser/exemplars/<surface>.md` file is plain, human-editable Markdown so authors can read, edit, prune, or commit exemplars directly in Git. Indicative entry shape:

```markdown
## Direct payoff instead of essayistic bridge
<!-- proser:exemplar id=direct-payoff-bridge source=human_edit doc=symbolic-verification.md tags=transitions,payoff,colon -->

### Before
That also gives you a practical payoff: when an invariant fails, `verdict test` hands you an exact violating test case.

### After
When an invariant fails, `verdict test` uses that counterexample to hand you an exact violating test case.

### Note
Avoid colon-announced essay transitions and distal "That" openers; lead directly with the concrete behavior.
```

- **Authorship and admission rules:**
  - `Before` and `After` are required non-empty passages (recommended 1 to 6 sentences; hard cap 1,500 chars each so exemplars stay focused on craft rather than full-page dumps).
  - `Note` is optional and preserves the human's verbatim wording when present.
  - `source` must be one of `human_edit`, `accepted_compare`, or `accepted_rewrite`.
  - When both global (`~/.proser/exemplars/<surface>.md`) and repo (`.proser/exemplars/<surface>.md`) files exist, entries are merged with repo entries preferred on duplicate `id` and given a tie-break preference during retrieval.
- **Retrieval rules:**
  - Filter to entries matching the active document's `surface` (plus optional `general.md` fallback).
  - Rank by lexical overlap against the active document/section context, recent user prompt, and exemplar `tags`/`Note`/`Before` tokens, breaking ties by repo-local scope and recency.
  - Inject at most `exemplars.maxRetrieved` (default `3`, configurable `0` to `5`) formatted before/after pairs into the active turn's workspace context (not the immutable base system prompt, preserving prompt-cache stability while adapting across docs and sections).

### Uncompressed `REVIEW.md` rule preservation

`src/roles/lint-pipeline.ts` compiles `REVIEW.md` into `CompiledReviewRule[]` using `roles.lintScanner`. To prevent compression collapse:

- **Verbatim rule text invariant:** The compiler prompt in `src/roles/lint-pipeline.ts` must preserve each rule's original examples, quoted trigger phrases, and exceptions verbatim inside `CompiledReviewRule.rule` rather than paraphrasing them into abstract labels.
- **Deterministic preservation check:** After compilation, if the compiled rule set drops quoted/backticked trigger examples from `REVIEW.md` or shrinks total rule text below a safety threshold relative to `REVIEW.md`, fall back to deterministic Markdown bullet/section splitting (preserving 100% of original wording) and emit a diagnostic warning.
- **`audit_guides` / Guide Doctor guard:** `src/roles/guide-doctor.ts` must never propose compressing, summarizing, or merging distinct concrete examples inside `REVIEW.md`.

## 5. Execution envelope, concurrency, and failure treatment

### Automatic post-write review-and-fix envelope (`tool_result`)

```text
1. `tool_result` fires for `edit` or `write` (`isError === false`):
     1a. Resolve target path against `repoRoot`.
     1b. Return unchanged immediately if the file is not Markdown, is under `.proser/**`,
         is a bound plan/brief file (`doc.plan`), or is outside the repo.
     1c. Resolve `docConfig` and `slug`; update `lastActiveDoc`.
     1d. Acquire `withDocLock(repoRoot, slug)`.
     1e. Read current content from disk (capture hash `beforeFixHash`).
     1f. Determine scan scope:
           - For `edit`: extract changed line ranges / sections from `event.details.patch`
             (fall back to full document if patch metadata is unavailable or >50% of lines changed).
           - For `write`: full document.
     1g. Run `runLintPipelineWithScan` (Tier 1 deterministic + Tier 2/3 uncompressed `REVIEW.md`,
         preferring a cross-family reviewer model when configured).
     1h. Partition findings (within scope, excluding any finding whose exact quote appears
         verbatim in the current user prompt):
           - `autoFixFindings`: Tier 1 deterministic issues (`em-dash`, `heading-trailing-period`,
             `unformatted-keyword-heading`, `banned-pattern`, `repeated-opener`) + moderated
             `REVIEW.md` findings with `severity === "blocking"`.
           - `advisoryFindings`: moderated `REVIEW.md` findings with `severity === "advisory"`
             (never auto-fixed).
     1i. If `autoFixFindings.length > 0` and `config.review?.autoFix !== false`:
           - Run bounded Scoped Fixer (default 1 pass; configurable `review.maxAutoFixPasses`,
             hard cap 2) receiving only the document (or affected sections), `autoFixFindings`
             (`{ quote, rule, detail, suggestion }`), and `TASTE.md`.
           - Validate fixer output: non-empty, preserves YAML frontmatter and fenced code blocks
             (unless a finding explicitly targets a code comment), does not introduce new Tier 1
             errors, and resolves or reduces the targeted findings.
           - Re-verify on-disk hash still equals `beforeFixHash`, then atomically write the
             repaired document to disk.
     1j. Persist `.proser/state/snapshots/<slug>.last.md` and update `.proser/state/state.json`
         (`lastCompiledHash`, `lastScan`) with the final on-disk content.
     1k. Release lock.
     1l. Return updated `ToolResultEventResult.content` preserving the original `edit`/`write`
         message plus:
           - `Auto-fixed:` compact list of applied Tier 1 / blocking fixes (rule + before -> after)
             so the main agent's view of the file stays exact.
           - `Unresolved blocking rules:` any blocking finding that could not be auto-fixed safely.
           - `Advisory hints:` any `advisoryFindings` (`quote`, `rule`, `suggestion`) for the main
             agent to act on or leave alone before replying to the user.
```

### Manual human edit -> exemplar capture envelope

```text
1. `before_agent_start`:
     - Compare registered/recently-active target docs against `.proser/state/snapshots/<slug>.last.md`.
     - If a doc changed on disk since the last Proser/agent write:
         1a. Capture unified diff via `captureManualIdeDiff(repoRoot, slug, target)`.
         1b. Extract contiguous prose before/after hunks (skipping pure whitespace, frontmatter,
             and code-only edits).
         1c. Persist extracted hunks to `.proser/state/pending-exemplars.json` and advance
             `.proser/state/snapshots/<slug>.last.md` to the human version so the same edit
             is not re-detected.
         1d. Inject a brief context note summarizing the human diff and noting that Editorial may
             offer to save worthy before/after hunks via `capture_exemplar` at a natural pause.
2. `capture_exemplar` (tool) or `/proser-exemplar` (command) on explicit user approval:
     - Validate `before`, `after`, `surface`, and `source` (`human_edit` | `accepted_compare` | `accepted_rewrite`).
     - Append atomically under file lock to `.proser/exemplars/<surface>.md` (or global
       `~/.proser/exemplars/<surface>.md` when `scope: "global"`).
     - Mark matching entry consumed in `.proser/state/pending-exemplars.json`.
```

### Failure and edge-case treatment

| Failure or edge case | Treatment |
| :--- | :--- |
| Main agent edits `.proser/` guides, config, or a bound plan file | `tool_result` skips review-and-fix (normal guide hygiene still runs on guide saves) |
| Model issues two separate `edit` calls to the same file in one batch | Pi serializes file mutations (`withFileMutationQueue`) and Proser acquires `withDocLock`; if Fixer rewrites a line targeted by a second parallel edit, Pi returns its standard `oldText not found` error and the model retries cleanly against the updated text |
| Fixer LLM fails, times out, or produces a corrupted rewrite (corrupts code fence, drops sections, or adds new Tier 1 errors) | Discard fixer output, preserve the main agent's written file unchanged, and include the unresolved blocking findings directly in the `tool_result` text so the main agent can fix them |
| Fixer changes text that still violates a rule | Stop after `maxAutoFixPasses` (default 1, hard max 2) and report remaining blocking items in `tool_result`; never enter an unbounded loop |
| `REVIEW.md` is absent and no deterministic issues exist | Tier 2/3 make zero LLM calls; `tool_result` updates the snapshot hash and returns immediately |
| `lintScanner` or `lintModerator` model is unavailable | Surface one deduplicated warning notification, apply any deterministic Tier 1 fixes that succeeded, and return cleanly without failing the `edit`/`write` call |
| User explicitly dictates exact wording that conflicts with a `REVIEW.md` rule | Findings matching verbatim substrings of the user's current turn prompt are excluded from `autoFixFindings` and surfaced only as advisory notes |
| External IDE edits the file while Fixer is running | `beforeFixHash` check under `withDocLock` aborts the fixer write without overwriting external edits and reports a warning in `tool_result` |
| `proser compare` verdict recorded (`human-review.json`) | Ingest verdict in `before_agent_start`; extract winning-vs-losing passage pair as a candidate in `pending-exemplars.json` (`source: "accepted_compare"`) without auto-promoting any guide rule |

## 6. Worked traces

### Trace 1: Native batched `edit` with blocking auto-fix and advisory hint

1. User asks Editorial to tighten two paragraphs in `symbolic-verification.md`.
2. Editorial issues one native `edit` call with `edits: [change1, change2]`.
3. Pi applies both edits on disk and fires `tool_result` with `EditToolDetails.patch`.
4. `reviewAndFixDocument` runs Tier 1 + uncompressed `REVIEW.md` lint scoped to the edited sections and finds:
   - 1 `blocking` finding: distal `"That also gives you a practical payoff:"` (rule `distal-demonstratives-and-colon-bridges`).
   - 1 `advisory` finding: repeated word echo in paragraph 2.
5. Scoped Fixer rewrites the `blocking` paragraph cleanly, passes validation and Tier 1 re-scan, writes atomically under `withDocLock`, and updates `.proser/state/snapshots/symbolic-verification.last.md`.
6. `tool_result` returns the `edit` confirmation plus `Auto-fixed: [distal-demonstratives-and-colon-bridges] ...` and `Advisory hints: ...`.
7. Editorial sees the exact updated text and the advisory hint in the same turn, decides whether to adjust paragraph 2, and replies to the user.

### Trace 2: Human manual rewrite captured as a before/after exemplar

1. User manually rewrites the opening of `symbolic-verification.md` in their IDE and messages Editorial.
2. `before_agent_start` detects hash drift against `.proser/state/snapshots/symbolic-verification.last.md`, captures the unified diff, extracts the opening before/after hunk into `.proser/state/pending-exemplars.json`, and advances the snapshot to the user's version.
3. Editorial completes the user's immediate request, then briefly offers to save the opening before/after rewrite to `.proser/exemplars/guide.md`.
4. User approves. Editorial calls `capture_exemplar` (`source: "human_edit"`), appending the pair verbatim with the user's short note.
5. On a later guide session, the exemplar retriever matches `surface: "guide"` and opening-section keywords, injecting this pair (plus up to 2 others) into the active turn context to calibrate cadence without adding any new rule to `surfaces/guide.md`.

## 7. Core invariants

1. **Direct write authority:** The Editorial agent modifies target documentation files directly through native `edit` and `write` without a forced multi-candidate drafting or diversification gate.
2. **In-call review and advisory visibility:** Post-write review, scoped blocking auto-fix, and advisory hints execute inside the `edit`/`write` `tool_result` boundary so the main agent sees the exact post-fix state and advisory hints before replying.
3. **Advisory is never auto-fixed:** Only Tier 1 deterministic issues and moderated `blocking` `REVIEW.md` findings enter the scoped Fixer; `advisory` findings are always surfaced as hints only.
4. **Uncompressed explicit rules:** Neither the lint compiler nor `audit_guides` may strip quoted examples, literal triggers, or exceptions from `REVIEW.md` rules.
5. **Strict exemplar provenance:** Only human-authored edits or explicitly accepted rewrites enter `.proser/exemplars/`. Unreviewed agent self-edits are never recorded as exemplars.
6. **No agent-minted orientation rules:** Agents never automatically promote structured rules, checklists, or rubrics into `PRODUCT.md`, `TASTE.md`, or `surfaces/<surface>.md`.
7. **Bounded termination:** Post-write auto-fixing is capped at `maxAutoFixPasses` (default 1, hard max 2).
8. **Snapshot consistency:** Every agent write, fixer write, and ingested human edit updates `.proser/state/snapshots/<slug>.last.md` and `state.json` so harness-authored fixes are never misdetected as manual human edits.
9. **Zero hardcoded model vendors:** All scanner, moderator, fixer, and critic models resolve through `.proser/config.json` / `~/.proser/config.json` and Pi's model registry (preferring cross-family reviewer routing when multiple providers are configured).

## 8. Alternatives considered

| Alternative | Decision | Structural reason |
| :--- | :--- | :--- |
| Defer review-and-fix to `agent_before_settle` instead of `tool_result` | **Rejected** | Runs after the assistant's reply text, hiding advisory hints from the main agent during the turn unless an extra forced continuation turn is injected; Pi's native `edit` tool already batches `edits[]` into one call and provides `EditToolDetails.patch` |
| Keep blocking native `edit`/`write` and route edits through `patch_doc` / `assemble_draft` | **Rejected** | Forces the model off native editing tools and creates ambiguity across overlapping edit tools |
| Auto-fix `advisory` findings alongside `blocking` findings | **Rejected** | Over-rewrites marginal or stylistic suggestions that belong to the main agent's judgment |
| Keep Shadow Rubric auto-promoting generalized rules into `TASTE.md` and `surfaces/*.md` | **Rejected** | Turns orientation prose into over-triggering checklists and loses concrete before/after craft nuance |
| Inject `REVIEW.md` directly into the Editorial agent's drafting system prompt | **Rejected** | Re-introduces negative-constraint checklist lock-up during drafting; keeping `REVIEW.md` on the post-write reviewer/fixer preserves open writing flow |

## 9. Acceptance direction

1. Native `edit` and `write` succeed on target Markdown docs in Pi interactive mode without triggering a diversification block; `.proser/state/**` remains protected, and `patch_doc` / `assemble_draft` are retired from the interactive tool surface.
2. Native `edit` and `write` on target Markdown docs run `reviewAndFixDocument` in `tool_result` (scoped to `EditToolDetails.patch` on `edit`, full file on `write`), auto-fixing Tier 1 and `blocking` `REVIEW.md` findings within the bounded pass limit and returning both the auto-fix summary and any `advisory` hints directly in the tool result without auto-fixing `advisory` findings.
3. `REVIEW.md` compilation preserves literal quoted examples and triggers without compression collapse, falling back deterministically if a compiler response drops triggers, and `audit_guides` never proposes compressing `REVIEW.md` rules.
4. Verbatim user-dictated text in the current turn is excluded from auto-fix, external concurrent disk edits abort the fixer write safely, and `.proser/state/snapshots/<slug>.last.md` stays synchronized so fixer writes never trigger false manual-edit detection.
5. Manual IDE diffs and `proser compare` picks populate pending exemplar candidates, `capture_exemplar` and `/proser-exemplar` write validated before/after pairs to `.proser/exemplars/<surface>.md`, and active turns retrieve at most `maxRetrieved` matching pairs into workspace context.
6. Agents no longer auto-promote rules into `PRODUCT.md`, `TASTE.md`, or `surfaces/<surface>.md`, while `explore_wording`, `draft_alternatives`, `critique_doc`, `consult_coach`, and `proser compare` remain callable on demand without mutating target docs automatically.
7. `proser lint --fix` invokes `reviewAndFixDocument` cleanly from the CLI.
8. `npm run typecheck`, `npm run build`, and `npm test` pass cleanly, and `dist/cli.js` remains executable.
