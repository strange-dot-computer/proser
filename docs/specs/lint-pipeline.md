# Proser Harness-Managed Lint Pipeline Specification

Status: `draft` (greenfield sandbox; breaking schema, CLI, and MCP changes are accepted before v1.0).

This specification defines Proser's three-tier, harness-managed prose lint pipeline: deterministic static checks, compiled `.proser/REVIEW.md` rule routing into focused fast/mid-tier neural scanning, and conditional heavy-model moderation.

Boundaries, authority rules, failure treatment, and invariants in this document are binding. Internal file layout, helper splits, and local TypeScript DTO shapes remain implementation choices.

## 1. Outcome and current-state problem

Today, Proser runs deterministic checks for broken links, duplicate headings, Unicode em dashes, and literal `bannedPatterns` in `src/scanner/static-scanner.ts`, while stylistic and `REVIEW.md` lints are emitted opportunistically inside `runPairwiseReviewer` and `runEditorialCritic` (`src/roles/critic.ts`). That arrangement has three structural limits:

1. **Attention competition and missed needles:** Asking the pairwise Reviewer to rank candidates on four rubric pillars while scanning every paragraph for mechanical LLM tics causes missed local violations (such as distal demonstratives or trailing non-parallel headings) and duplicate warnings across position-swapped passes.
2. **Post-repair and standalone blind spots:** When `draft_doc` runs an auto-repair pass, surfaced `lintWarnings` come from the pre-repair review and miss regressions introduced during repair. Manual edits and pre-publish audits have no fast standalone lint path short of invoking a full reasoning Reviewer.
3. **Unenforced `REVIEW.md` routing:** Negative rules and micro-style suppressions written in `.proser/REVIEW.md` remain flat prose. Neither the Editorial agent nor the harness separates checks that belong in deterministic code from checks that need focused scanning or full editorial judgment.

This pipeline makes execution strategy selection the harness's job rather than an agent decision, gives every `.proser/REVIEW.md` rule a dedicated execution path, runs automatically on post-repair drafts and on demand (`lint_doc`, `proser lint`, `proser_lint`), and preserves non-blocking review semantics.

### Delivery-graph position

- **Builds on:** [Proser Architecture Specification](./architecture.md) (Stage 0 Static Scanner, `.proser/REVIEW.md` layering, `.proser/state/` ephemeral storage) and `feat/reviewer-routing-and-lints` (`lintWarnings` surfacing and `REVIEW.md` guide routing).
- **Independent of:** Multi-document site-graph validation and sandboxed snippet execution.

## 2. Target architecture

```text
  .proser/REVIEW.md (+ global REVIEW.md + review-targeted shadow rubric entries)
         │
         │  on content-hash change: harness compiles & caches rule plan
         ▼  (.proser/state/compiled-review-rules.json)
  ┌────────────────────────────────────────────────────────────────────────────┐
  │                    PROSER HARNESS LINT PIPELINE                            │
  │                                                                            │
  │  Tier 1: Deterministic Static Checks (0 ms, 0 LLM tokens, always on)       │
  │   ├─► existing: broken-link, duplicate-heading, em-dash, banned-pattern    │
  │   ├─► built-in: repeated-opener (adjacent), heading-trailing-period,       │
  │   │             unformatted-keyword-heading (configured keywords)          │
  │   └─► compiled deterministic patterns from REVIEW.md                       │
  │                                                                            │
  │  Tier 2: Focused Neural Scanner (`roles.lintScanner`, raw Markdown as-is)  │
  │   ├─► compiles `focused_scan` rules into execution lenses / rule units     │
  │   ├─► selects strategy automatically (clustered lenses vs. per-rule        │
  │   │   1-warmup + parallel cached fan-out; skips warmup on short docs)      │
  │   ├─► high-recall prompt + compact JSON `{quote, rule, detail, suggestion}`│
  │   └─► strict grounding filter via `isQuoteGroundedInDoc()` (0 tokens)      │
  │                                                                            │
  │  Tier 3: Conditional Heavy Moderator (`roles.lintModerator`)               │
  │   ├─► skipped completely (0 calls, 0 ms) when Tier 2 emits 0 grounded hits │
  │   ├─► given raw draft + TASTE.md + deduplicated grounded candidates        │
  │   └─► prunes false positives (`drop`), assigns severity (`blocking` vs.    │
  │       `advisory`), and upgrades suggestions to match house voice           │
  └────────────────────────────────────────────────────────────────────────────┘
         │
         ├──► Standalone: `lint_doc` (Pi tool), `proser lint <doc>` (CLI), `proser_lint` (MCP)
         └──► `draft_doc`, `assemble_draft`, and `select_draft`: run on the final published draft and persist `postLint` in `review.json`
```

### Initial implementation slice

The initial slice delivers all three tiers, hash-cached `REVIEW.md` compilation, `lint_doc` / `proser lint` / `proser_lint` surfaces, post-repair execution in `draft_doc`, and per-role configuration (`roles.lintScanner`, `roles.lintModerator`, `lint.*`, `review.lint*`).

### Future features / Deferred

- Automatic section-windowed fan-out for documents exceeding 2,000 words on strictly local rules.
- Feeding Tier 2 candidates directly into `runPairwiseReviewer` before candidate ranking so the Reviewer moderates pre-found lints in the same call.
- Comparative diff-only scanning (`before -> after`) for localized surgical edits.

## 3. Domain and responsibility boundaries

### Tier ownership

| Component | Owner / Role | Inputs | Outputs | Boundaries |
| :--- | :--- | :--- | :--- | :--- |
| **Rule Compiler** | Harness (`roles.lintScanner` or deterministic fallback) | Layered `REVIEW.md` + active `target: "review"` shadow rubric entries | Cached `CompiledReviewPlan` (`deterministic`, `focused_scan`, `macro_reviewer`) | Never edits `REVIEW.md`; derived cache is disposable and rebuilt on hash mismatch |
| **Tier 1 Static Scanner** | `src/scanner/static-scanner.ts` | Target Markdown, repo doc inventory, `lint.*` config, compiled `deterministic` rules | `ScanLintIssue[]` + deterministic `LintFinding[]` | Zero LLM calls; ignores fenced code blocks and YAML frontmatter |
| **Tier 2 Focused Scanner** | `roles.lintScanner` | Raw Markdown draft (as-is, no pre-parsing cherry-picks), compiled `focused_scan` rules/lenses, optional `PRODUCT.md` | Grounded candidate findings (`quote`, `rule`, `section`, `detail`, `suggestion`) | Read-only; drops any finding failing `isQuoteGroundedInDoc()`; never mutates target files |
| **Tier 3 Heavy Moderator** | `roles.lintModerator` | Raw Markdown draft, layered `TASTE.md`, deduplicated grounded Tier 2 candidates | Moderated `LintFinding[]` (`severity: "blocking" | "advisory"`, upgraded `suggestion`, dropped audit summary) | Runs only when Tier 2 emits at least one grounded candidate; never invents new ungrounded quotes |
| **Editorial Reviewer** | `roles.critic` | Draft(s), plan, guides, `macro_reviewer` lenses | 4-pillar scores, winner, `remainingDefects`, holistic `lintWarnings` | Retains macro editorial lenses (altitude, proof boundaries, companion-plan deferrals, cross-doc duplication) |

### Rule classification and harness strategy selection

The harness chooses how each rule executes without asking the Editorial agent:

| Rule class | Examples | Execution strategy |
| :--- | :--- | :--- |
| **`deterministic`** | Em dashes, forbidden internal product names, trailing periods on headings, 3+ adjacent repeated openers, unbackticked language keywords in headings | Executed in Tier 1 (`static-scanner.ts`) via regex/AST at 0 ms and 0 tokens |
| **`focused_scan`** | Distal `"those"`/`"that"` demonstratives, sibling heading grammar parallelism, stacked `"without [gerund]"` clauses, `predicate` vs. `filter` in SQL prose, code comments repeating syntax | Executed in Tier 2 on raw Markdown as-is. Strategy defaults to `"auto"`: groups rules into compact coherent lenses (2 to 3 lenses) for non-Anthropic/uncached providers, or runs 1-warmup + parallel per-rule fan-out when `review.lintStrategy === "fanout"` or when a prompt-cached provider is configured (skipping sequential warmup when estimated doc tokens < 1,200) |
| **`macro_reviewer`** | Dual-altitude calibration, learning journey and Core Truths, verification boundary accuracy, companion-plan deferral discipline, sub-README overview duplication | Left to `roles.critic` during `draft_doc` / `critique_doc`; excluded from Tier 2 fast scanning |

### Deterministic check contracts (Tier 1)

All Tier 1 checks skip YAML frontmatter and fenced code blocks (` ``` ` / `~~~`):

1. **`repeated-opener`:** Flags 3 or more **consecutive** prose units (adjacent paragraphs, consecutive subsection opening paragraphs, or consecutive sibling list items) starting with the same normalized first word (configurable minimum run via `lint.repeatedOpenerMinRun`, default `3`; disable with `0`). Non-adjacent repeats across distant sections stay in telemetry (`proseTelemetry.repeatedOpeners`) rather than firing `lintIssues`.
2. **`heading-trailing-period`:** Flags Markdown headings (`#` through `######`) whose visible text ends with `.` (excluding ellipsis `...`) when `lint.forbidHeadingTrailingPeriod` is `true` or when a compiled `REVIEW.md` deterministic check enables it.
3. **`unformatted-keyword-heading`:** When `lint.headingKeywords` is configured (or populated by compiled deterministic rules), flags any configured keyword appearing as a standalone whole word outside inline code backticks inside a Markdown heading (`#` through `######`). Substrings inside larger identifiers or words already wrapped in backticks do not trigger.
4. **Compiled literal/regex patterns:** Any `deterministic` patterns compiled from `REVIEW.md` execute through the same `banned-pattern` matcher outside code fences.

## 4. Authority vs. derived projections

| Artifact | Path | Authority status | Owner |
| :--- | :--- | :--- | :--- |
| **Review criteria guide** | `.proser/REVIEW.md` (+ global `~/.proser/REVIEW.md` / `~/.config/proser/REVIEW.md`) | Authoritative human/Coach rules | Human / Coach |
| **Shadow rubric review entries** | `.proser/state/shadow-rubric.json` (`target: "review"`, active) | Authoritative working review hypotheses | Coach |
| **Lint configuration** | `.proser/config.json` (`roles.lintScanner`, `roles.lintModerator`, `lint.*`, `review.*`) | Authoritative configuration | Human / repo |
| **Compiled review rule plan** | `.proser/state/compiled-review-rules.json` | Derived disposable projection (keyed by SHA-256 of layered review inputs + schema version) | Harness |
| **Post-lint run snapshot** | `postLint` field in `.proser/state/runs/<doc>/<run>/review.json` | Derived provenance snapshot | Harness |

### Projection rules

- `.proser/state/compiled-review-rules.json` may be deleted at any time; the harness rebuilds it on the next lint pass whenever the input hash or compiler version changes.
- Handlers and agents never mutate `compiled-review-rules.json` directly; all durable rule edits go to `.proser/REVIEW.md` or `.proser/config.json`.

## 5. Configuration and role routing

Proser remains strictly backend-agnostic in `src/` with zero hardcoded model vendors or default model IDs.

### New role and config fields (indicative shape)

- **`roles.lintScanner` (`RoleModelConfig`):** Model and reasoning effort for Tier 2 scanning and `REVIEW.md` compilation. Default reasoning: `"low"`. Resolution fallback chain: `roles.lintScanner` -> `roles.critic` -> `defaults`.
- **`roles.lintModerator` (`RoleModelConfig`):** Model and reasoning effort for Tier 3 moderation. Default reasoning: `"medium"`. Resolution fallback chain: `roles.lintModerator` -> `roles.critic` -> `defaults`.
- **`lint` (`ProserLintConfig`):**
  - `forbidHeadingTrailingPeriod?: boolean` (default `false`)
  - `headingKeywords?: string[]` (default omitted)
  - `repeatedOpenerMinRun?: number` (default `3`; `0` disables)
- **`review` (`ProserReviewConfig`):**
  - `lintPipeline?: boolean` (default `true`; runs Tier 2 + Tier 3 when `REVIEW.md` or active `target: "review"` shadow entries exist)
  - `lintStrategy?: "auto" | "single_pass" | "clustered" | "fanout"` (default `"auto"`)
  - `lintModeration?: boolean` (default `true`; disables Tier 3 when `false`)

### Model selection guidance (eval-backed)

Offline evaluations on 31 real documentation drafts across five decision models, Cloudflare Clairic, and five generative model tiers (ultra-cheap through mid-tier paired with a frontier Moderator) established four practical configuration recommendations for users and agents configuring `.proser/config.json` or `~/.proser/config.json`:

1. **Prefer the Gemini model family (`gemini-helium` and above) for linguistic and prose-taste lints:** `gemini-helium` (even at minimal/low reasoning) achieved the highest recall and fastest latency among scanned tiers on distal demonstratives, sibling heading parallelism, and subtle phrasing checks, while frontier Gemini models (`gemini-4-neon`) and `gpt-6.2-sol` performed well as heavy Moderators and Reviewers. Configure `roles.lintScanner` to a Gemini Helium-class or higher model when available, and `roles.lintModerator` / `roles.critic` to a frontier model.
2. **Ultra-low-cost cached alternative:** `claude-haiku-5.5` with explicit prompt caching achieved >90% cache hit rates on parallel per-rule fan-out at roughly one-tenth the cost of mid-tier scanners, making it a strong budget choice when paired with a frontier Moderator.
3. **Avoid timid tiny generative models and decision models for open-ended prose linting:** `gemini-3.5-flash-lite` collapsed to near-zero recall under standard lint prompts, and non-generative decision models (`gemini-decision-2`, `jev-1.14`, `jev-1.16`, `clef-2`, `gpt-6-luna-decisions`) suffered severe needle-in-a-haystack probability dilution on raw full-document prose. Keep decision models for Proser's short-input control-flow gates (`intentGuard`, Coach pre-filtering, mutation generality).
4. **Keep mechanical checks deterministic:** Counting repeated consecutive openers failed across every evaluated decision and generative model (0% to 20% recall) and is handled deterministically in Tier 1.

## 6. Execution envelope and failure treatment

### `runLintPipeline` execution sequence

```text
runLintPipeline({ repoRoot, docConfig, config, llm, draft?, strategy? })
  1. Resolve target draft (in-memory `draft` override or read `docConfig.target`)
  2. Resolve layered `REVIEW.md` + active `target: "review"` shadow rubric entries
  3. If review rules exist and `review.lintPipeline !== false`:
       3a. Compute SHA-256 hash of layered review rules + compiler schema version
       3b. Load `.proser/state/compiled-review-rules.json`; on miss/mismatch,
           compile via `roles.lintScanner` (with deterministic fallback parser on error)
           and write atomically under `.proser/state/`
  4. Run Tier 1 deterministic checks (`runStaticScan` + compiled `deterministic` rules)
  5. If compiled `focused_scan` rules exist and `review.lintPipeline !== false`:
       5a. Select Tier 2 execution plan (`single_pass` | `clustered` | `fanout`):
           - for `fanout` or multi-lens on docs >= 1,200 estimated tokens:
             run Lens/Rule #1 sequentially to warm prefix cache, then run #2..N in parallel
           - on short docs (< 1,200 tokens): run all lenses/rules in parallel immediately
       5b. Filter every candidate through `isQuoteGroundedInDoc(quote, draft)` and deduplicate
  6. If grounded Tier 2 candidates >= 1 and `review.lintModeration !== false`:
       6a. Invoke Tier 3 Moderator (`roles.lintModerator`) with raw draft, `TASTE.md`,
           and deduplicated grounded candidates
       6b. Keep `keep_blocking` and `keep_advisory` verdicts with final upgraded suggestions;
           drop `drop` verdicts and record dropped count/reasons in metadata
  7. Return structured `LintPipelineResult` (deterministic findings, moderated neural warnings,
     dropped count, compiled plan metadata, models used) without modifying `<doc>.md`
```

### Post-publish integration

After `draft_doc` finishes optional auto-repair and writes the final draft to disk, and after `assemble_draft` or `select_draft` publishes its output, if `review.lintPipeline !== false` and compiled review rules (or deterministic lints) apply, the harness runs `runLintPipeline` against the **final published draft**:

- If `draft_doc` applied auto-repair, post-repair pipeline warnings replace stale pre-repair `lintWarnings` (preserving any holistic Reviewer warnings whose quotes still appear verbatim in the repaired draft).
- If no auto-repair ran, pipeline warnings merge cleanly (deduplicated by normalized quote) with any Reviewer `lintWarnings`.
- `review.json` persists `postLint` alongside `postScan`.
- If `.proser/REVIEW.md` is absent and no review-targeted shadow rubric entries exist, Tier 2 and Tier 3 perform zero LLM calls.

### Failure and edge-case treatment

| Failure or edge case | Treatment |
| :--- | :--- |
| `.proser/REVIEW.md` is missing or empty (and no review shadow entries) | Run Tier 1 deterministic checks only; skip Tier 2 and Tier 3 with 0 LLM calls |
| Rule compiler LLM call fails or returns invalid JSON | Fall back to deterministic Markdown bullet/lens extraction (`focused_scan` lenses) without caching a corrupted plan |
| Scanner emits an ungrounded or paraphrased quote | Drop immediately in Stage 2 grounding filter before calling the Moderator |
| One parallel scanner lens fails | Preserve findings from succeeding lenses and surface the partial error in metadata without crashing `draft_doc` |
| Moderator call fails or omits a candidate ID | Fail safe: retain the grounded scanner candidates as `advisory` with original suggestions and record a moderation warning |
| Target document contains code fences with banned words or repeated openers | Tier 1 ignores fenced code blocks and YAML frontmatter; Tier 2 prompts explicitly exclude code blocks unless the rule targets code comments |

## 7. Core invariants

1. **Harness-owned routing:** The Editorial agent never chooses between deterministic checks, single-pass scanning, or cached fan-out; the harness resolves execution strategy from `REVIEW.md` compilation and config.
2. **Zero hardcoded vendor/model IDs in `src/`:** All model selection flows through `roles.lintScanner`, `roles.lintModerator`, `roles.critic`, and `defaults`.
3. **Strict quote grounding:** Every neural lint warning surfaced to the user or Moderator must match a verbatim substring of the evaluated draft via `isQuoteGroundedInDoc()`.
4. **Zero-cost clean moderation:** Tier 3 Moderator never runs when Tier 2 produces zero grounded candidates.
5. **Non-blocking by default:** `lint_doc`, `proser lint`, `proser_lint`, and `draft_doc` post-lint never silently rewrite `<doc>.md`.
6. **Disposable compilation cache:** `.proser/state/compiled-review-rules.json` is purely derived from authoritative `.proser/REVIEW.md` and shadow rubric inputs and is rebuilt automatically on hash mismatch.

## 8. Alternatives considered

| Alternative | Decision | Structural reason |
| :--- | :--- | :--- |
| Non-generative decision models (`gemini-decision-2`, `jev-*`, `clef-2`) as a doc-level `REVIEW.md` gate | **Rejected** | Offline evals showed severe needle-in-a-haystack probability dilution on raw full-document prose (17% to 50% recall at fixed thresholds) and no quote/rewrite extraction without a second generative pass |
| Cloudflare Clairic span extraction over `REVIEW.md` | **Rejected** | Multi-pass list decoding produced 15s to 38s latency, ~80K billed input tokens/doc, and 0% span extraction on distal demonstratives and heading grammar |
| LLM-based repeated-opener detection | **Rejected** | All evaluated decision and generative models scored 0% to 20% recall on consecutive repeated openers; deterministic AST/line scanning is exact at 0 ms |
| Relying solely on `runPairwiseReviewer` for all `REVIEW.md` lints | **Rejected** | Leaves post-repair drafts, manual edits, and standalone audits unchecked and dilutes Reviewer attention across 4-pillar scoring and micro-tics |

## 9. Acceptance direction

1. Tier 1 deterministically catches consecutive `repeated-opener` runs (ignoring non-adjacent repeats and code fences), `heading-trailing-period`, `unformatted-keyword-heading` (ignoring backticked keywords and substrings), and compiled deterministic `REVIEW.md` patterns.
2. `REVIEW.md` compilation caches by content hash under `.proser/state/compiled-review-rules.json`, reuses the cache on repeated runs, and recompiles immediately when `REVIEW.md` changes.
3. Tier 2 filters out ungrounded quotes before Stage 3, runs warm-up-then-parallel on multi-lens/fanout long docs, and skips Stage 3 with 0 Moderator calls when grounded candidates are empty.
4. Stage 3 Moderator prunes `drop` findings, preserves `blocking` and `advisory` findings with upgraded suggestions, and fails safe to grounded scanner warnings if the Moderator errors.
5. `lint_doc` (Pi), `proser lint <doc>` (CLI), and `proser_lint` (MCP) run the pipeline read-only without modifying `<doc>.md`; `draft_doc` runs the pipeline on the final post-repair draft when `REVIEW.md` rules exist and persists `postLint` in `review.json`.
6. `npm run typecheck`, `npm run build`, and `npm test` pass cleanly, and `dist/cli.js` remains executable.


### Post-patch review

After atomic publication, `patch_doc` runs the static scan and configured lint pipeline, persists the scan snapshot, and updates review flags. A single critic pass reviews the unified patch diff and resulting document against layered guides for transition glitches, newly introduced repetition, and terminology or factual regressions. If the critic fails, the published patch and lint results remain available with a warning. The coach log records patch operations, exploration references, lint results and seam findings.
