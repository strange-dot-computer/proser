# Plan Format and Role Contracts Specification

Status: `draft`.

This specification defines the optional `<doc>.plan.md` brief conventions, role input/output contracts, Writer lifecycle protocol, and host-agent yield contract for Proser v0.2. It complements [Architecture specification](./architecture.md).

## 1. Optional editorial brief (`<doc>.plan.md`)

A document plan is an optional, human-editable editorial brief owned by the Curator. Documents may keep a plan beside the doc, in `.proser/plans/`, in a gitignored ephemeral folder, or omit a plan file altogether and rely on Curator session memory plus `steerPrompt` and `background`.

### Recommended freeform brief concepts (non-binding by default)

When the Curator writes a brief and no custom `PLANS.md` is configured, Proser teaches an article-shaped brief in terse, plain bullet points (never long draft prose or rigid meta-buckets):

- **Audience, goal, and macro scope:** Who arrives cold, the single job the document owns, and a tight scope boundary (never an exhaustive laundry list of exclusions).
- **Document arc (micro-TOC):** A compact 4 to 8 line numbered skeleton of the whole article drafted first so the Curator evaluates holistic flow and eliminates redundant sections before planning individual beats.
- **Section-by-section beats:** Mirror the real article's sections from the micro-TOC. Under each beat, note terse key takeaways (at section, paragraph, or sentence granularity as needed), proof artifacts, and any smaller details intentionally deferred at that beat (with link handoffs) to keep beat-to-beat pacing clean.
- **Preserved anchors & verified facts:** Pinned elements (logo HTML, legal/trademark footers, required snippets) and user-facing verified behavior.

### Plan hygiene rules (freeform by default, strict opt-in)

- **Always-on invariant:** Negative-constraint graveyard headings (`## Feedback history`, `## Adjustments`, `## Rules to avoid`, `## Do not ...`) are rejected deterministically on `write_plan`. Reconcile feedback in place instead.
- **Opt-in strict checks (`lint` in `.proser/config.json`):** `requireFrontmatter`, `requireDefaultSections`, `forbidImperativeHeadings`, `requireCoreTakeaways`, `maxTakeawaysPerSection`, `forbidEmDash`, and `maxPlanLines` default to relaxed values so freeform briefs pass without ceremony, and can be enabled per repository when a stricter schema is desired.
- **Output-prose checks (`lint.forbidEmDash`, `lint.bannedPatterns`):** Applied deterministically by the Static Scanner to the rendered `<doc>.md` (outside fenced code blocks) on every run. `lint.forbidEmDash` applies to rendered output prose and does not reject internal `.plan.md` briefs unless `lint.forbidPlanEmDash: true` is explicitly set.

### Named guidance files and composable layering

Guidance files map 1-to-1 to the shared taste layer, each agent lifecycle, and document surfaces. Proser auto-discovers them in deterministic precedence order (`~/.config/proser/<NAME>` -> `.proser/<NAME>` -> `<repo-root>/<NAME>` -> explicit paths in `guides.*`, supporting single paths or arrays), stripping YAML frontmatter from external skill files:

| Guidance file | Config key | Routed to | Purpose |
| :--- | :--- | :--- | :--- |
| **`TASTE.md`** | `guides.taste` | Curator + Writer | Shared voice posture, audience assumptions, terminology, and positioning taste |
| **`CURATOR.md`** | `guides.curator` (`guides.planner`) | Curator | Curation behavior, altitude discipline, pushback, and Writer rotation guidance |
| **`WRITER.md`** | `guides.writer` | Writer | Prose-level style guides, sentence craft, and beat-to-beat rhythm |
| **`REVIEW.md`** | `guides.review` (`guides.coldReader`) | Blind Cold-Reader | Cold-reader and beat-to-beat craft review rubric |
| **`surfaces/<surface>.md`** | `guides.surfaces.<surface>` | Writer | Document-type craft (`readme`, `guide`, `quickstart`, `tutorial`, `landing`, `blog`, `release`, or external skills such as `writing-product-docs/SKILL.md`) |
| **`PLANS.md`** *(optional)* | `guides.plan` | Curator | Overrides the built-in brief teaching when a repo wants a custom planning style |

## 2. Role contracts

The Curator and Writer use the same exploration target as `exploration_agent` when they delegate local research. See [Subagent configuration](./architecture.md#subagent-configuration) for backend selection and inheritance.

### Role 0: Static Output Scanner (deterministic, 0 LLM tokens)

- **Inputs:** Repo root, `.proser/config.json` (`lint.forbidEmDash`, `lint.bannedPatterns`), target `<doc>.md`.
- **Outputs:** `.proser/state/facts/<doc-slug>.scan.json` containing git HEAD/dirty state, `package.json` summary, markdown doc + anchor inventory, and deterministic `lintIssues` on `<doc>.md`:
  - `broken-link`: Missing relative file or heading anchor.
  - `duplicate-heading`: Repeated heading slug in the document.
  - `em-dash`: Unicode `U+2014` outside code fences (when `lint.forbidEmDash` is enabled, or reported as advisory).
  - `banned-pattern`: Matches any configured string or regex in `lint.bannedPatterns` outside code fences.

### Role 1: Curator / Editorial Planner (stateful per document)

- **Session lifecycle:** Persistent JSONL session (`.proser/state/sessions/<doc-slug>.jsonl`) per document.
- **Allowed tools:** `read_plan`, `write_plan`, `read_doc`, `read_peer_doc(path)`, `read_facts`, `read_verdicts`, and (only when `researchMode !== "host"`) `research_code(question)`.
- **Forbidden tools:** Any write tool targeting `<doc>.md`.
- **Inputs per turn:** Verbatim user feedback, optional `verified_facts` supplied by the host, Writer session telemetry (`writerTurnCount`, `consecutiveTonalRevisions`, `lastReviewFlags`, `manualEditDetected`), and current static scan lint issues.
- **Output contract (JSON compile directive):**
  ```json
  {
    "mode": "continue | fresh_doc | fresh_section | none | needs_research",
    "anchored": true,
    "targetSection": "One container, one bucket",
    "steerPrompt": "Swap docker run to AUTH_MODE=none and lead directly into Getting started without mentioning buf HTTPS mechanics.",
    "background": "AUTH_MODE defaults to static; AUTH_MODE=none disables token checks.",
    "peerDocs": ["docs/getting-started.md"],
    "researchQuestions": ["Does AUTH_MODE=none work without TOKENS?"],
    "questions": ["Optional human editorial decision when mode is none"],
    "summary": "1-2 sentence summary of editorial decision."
  }
  ```
- **Steering discipline:** `steerPrompt` positively frames editorial intent and structure rather than forwarding numbered `"Do not imply X; clarify Y"` diff checklists (reserving verbatim wording notes only when the user explicitly specified exact phrasing). When feedback requests a structural adjustment, spans 3+ conceptual reframes, follows 2+ consecutive tonal fixes, follows a manual edit, or exceeds ~3 Writer turns, the Curator selects `fresh_section` or `fresh_doc` instead of `continue` (which is reserved for 1 to 2 localized surgical polishes).
- **Non-binding guidance proposals (`suggestedGuidance`):** When user feedback surfaces a reusable craft principle, the Curator may return `{ target, principle, rationale }` entries in `suggestedGuidance` for human approval without modifying guidance files automatically.

### Role 2: Managed-Lifecycle Writer

- **Session lifecycle:** Persisted in `.proser/state/sessions/<doc-slug>.writer.jsonl` with counters in `.proser/state/state.json`.
  - **`continue`:** Appends a focused follow-up user turn (`steerPrompt`, updated facts/brief delta) to the active Writer session. Automatically upgrades to `fresh_doc` (`anchored: true`) if no Writer session exists or if a manual edit occurred on disk.
  - **`fresh_doc`:** Starts a brand-new Writer session with the style guide, optional brief, `steerPrompt`, `background`, `exemplar`, `peerDocs`, and (when `anchored !== false`) the current `<doc>.md`. Setting `anchored: false` (`--clean-slate`) omits `<doc>.md` for a full re-synthesis.
  - **`fresh_section`:** Starts a brand-new Writer session for `targetSection`, providing frozen preceding and following sections for voice continuity and splicing the result in place.
- **Allowed tools:** None by default. When `writer.allowCodeRead: true` is opted in, grants bounded read-only repo tools (`read_file`, `glob_files`, `grep_files`).
- **Forbidden inputs:** Coding-agent system prompts, STE reference rules, and Curator multi-turn debug history.
- **Positive re-synthesis & brief latitude:** When responding to editorial direction, the Writer reconsiders the underlying intent and positively rewrites affected beats in one cohesive voice rather than bolting defensive clarifications onto existing sentences (unless verbatim wording was requested). The Writer has explicit latitude to tighten or drop clunky brief phrasing while preserving verified facts and anchors.
- **Missing-information escape hatch:** If critical facts, links, or snippets are missing, the Writer outputs a fenced `proser-needs-info` JSON block without modifying `<doc>.md`. Trailing advisory `<!-- proser:gaps [...] -->` comments are stripped before writing and surfaced in the result.

### Role 3: Optional Review Passes (non-blocking by default)

- **Blind Cold-Reader (`coldReader`):** Receives `<doc>.md` only (blind to brief, code, and chat history). Flags `blocking-friction`, `unearned-jargon`, `cadence-drop`, `dead-weight`, or `ok`.
- **Factual Verifier (`verifier`):** Receives `<doc>.md`, `.scan.json`, `.facts.json`, and read-only repo tools. Checks stated claims, commands, flags, defaults, and links (`verified`, `stale`, `unshipped`, `broken-link`, `uncertain`) without critiquing voice.
- **Non-blocking default:** `reviseDocument` records review verdicts in `.proser/state/verdicts/<doc-slug>.json` and returns them alongside `postScan.lintIssues` without auto-mutating `<doc>.md`. Setting `review.autoRepair: true` enables a single bounded factual repair cycle.

## 3. Host integration contract (MCP and Coordinator Skill)

When a host coding agent drives Proser:

1. **Forward user feedback verbatim** in `raw_user_feedback` without rewriting tone or pacing notes into checklists.
2. **Supply known behavioral facts** in `verified_facts` when recent code changes affect the document.
3. **Answer `needs_research` yields economically:** If `proser_revise` returns `directive.mode === "needs_research"` with `researchQuestions`, the host coding agent answers those concrete mechanical questions using its own repo tools and re-calls `proser_revise` with the answers in `verified_facts`.
4. **Expose lifecycle control:** Both CLI (`--continue`, `--fresh`, `--clean-slate`, `--section`, `--research-mode`) and MCP (`writer_lifecycle`, `target_section`, `research_mode`) let the caller override Writer lifecycle and research mode directly.
5. **Surface review findings honestly:** Report `postScan.lintIssues`, `verdicts`, and `writerGaps` without manually patching disclaimers into `<doc>.md`.
