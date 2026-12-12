# Plan Format and Role Contracts Specification

Status: `draft`.

This specification defines the optional `<doc>.plan.md` brief conventions, role input/output contracts, Writer lifecycle protocol, and host-agent yield contract for Proser v0.2. It complements [Architecture specification](./architecture.md).

## 1. Optional editorial brief (`<doc>.plan.md`)

A document plan is an optional, human-editable editorial brief owned by the Curator. Documents may keep a plan beside the doc, in `.proser/plans/`, in a gitignored ephemeral folder, or omit a plan file altogether and rely on Curator session memory plus `steerPrompt` and `background`.

### Recommended freeform brief shape (non-binding by default)

When the Curator writes a brief and no custom `guides.plan` (`PLANS.md`) is configured, Proser recommends a lightweight structure:

- **Reader and goal:** Who is arriving cold and what decision or task this page serves.
- **Arc / sections:** High-level beat sequence, key takeaways, and proof artifacts (snippets, commands, tables).
- **Explicit deferrals:** Topics intentionally kept off this page and where they link out.
- **Preserved anchors:** Verbatim elements (logo HTML, legal/trademark footers, pinned snippets) that survive revisions unless explicitly removed.
- **Voice notes & verified facts:** Concise register cues and user-facing verified behavior.

### Plan hygiene rules (freeform by default, strict opt-in)

- **Always-on invariant:** Negative-constraint graveyard headings (`## Feedback history`, `## Adjustments`, `## Rules to avoid`, `## Do not ...`) are rejected deterministically on `write_plan`. Reconcile feedback in place instead.
- **Opt-in strict checks (`lint` in `.proser/config.json`):** `requireFrontmatter`, `requireDefaultSections`, `forbidImperativeHeadings`, `requireCoreTakeaways`, `maxTakeawaysPerSection`, `forbidEmDash`, and `maxPlanLines` default to relaxed values so freeform briefs pass without ceremony, and can be enabled per repository when a stricter schema is desired.
- **Output-prose checks (`lint.forbidEmDash`, `lint.bannedPatterns`):** Applied deterministically by the Static Scanner to the rendered `<doc>.md` (outside fenced code blocks) on every run.

### Configurable guides (`Taste.md` and surface guides)

Repositories and users customize editorial and writing taste via markdown files in `.proser/config.json` (or `~/.config/proser/config.json`):

- `guides.surfaces.<surface>`: Primary style guide / `Taste.md` injected into the Writer system prompt for any built-in (`readme`, `guide`, `quickstart`, `tutorial`, `landing`, `release`) or custom (`blog`, `adr`, `launch`) surface.
- `guides.plan`: Optional custom planning structure guide (`PLANS.md`) for the Curator.
- `guides.planner`: Optional Curator editorial taste guide (altitude, curation criteria, deferral policy).
- `guides.coldReader`: Optional rubric for the Blind Cold-Reader review pass.

## 2. Role contracts

### Role 0: Static Output Scanner (deterministic, 0 LLM tokens)

- **Inputs:** Repo root, `.proser/config.json` (`lint.forbidEmDash`, `lint.bannedPatterns`), target `<doc>.md`.
- **Outputs:** `.proser/facts/<doc-slug>.scan.json` containing git HEAD/dirty state, `package.json` summary, markdown doc + anchor inventory, and deterministic `lintIssues` on `<doc>.md`:
  - `broken-link`: Missing relative file or heading anchor.
  - `duplicate-heading`: Repeated heading slug in the document.
  - `em-dash`: Unicode `U+2014` outside code fences (when `lint.forbidEmDash` is enabled, or reported as advisory).
  - `banned-pattern`: Matches any configured string or regex in `lint.bannedPatterns` outside code fences.

### Role 1: Curator / Editorial Planner (stateful per document)

- **Session lifecycle:** Persistent JSONL session (`.proser/sessions/<doc-slug>.jsonl`) per document.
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
- **Steering discipline:** `steerPrompt` carries only the current forward-looking delta and editorial intent, never a cumulative log of past mistakes. When Writer telemetry shows 2+ consecutive tonal fixes, a review regression, a manual edit, or a structural pivot, the Curator selects `fresh_section` or `fresh_doc` instead of `continue`.

### Role 2: Managed-Lifecycle Writer

- **Session lifecycle:** Persisted in `.proser/sessions/<doc-slug>.writer.jsonl` with counters in `.proser/state.json`.
  - **`continue`:** Appends a focused follow-up user turn (`steerPrompt`, updated facts/brief delta) to the active Writer session. Automatically upgrades to `fresh_doc` (`anchored: true`) if no Writer session exists or if a manual edit occurred on disk.
  - **`fresh_doc`:** Starts a brand-new Writer session with the style guide, optional brief, `steerPrompt`, `background`, `exemplar`, `peerDocs`, and (when `anchored !== false`) the current `<doc>.md`. Setting `anchored: false` (`--clean-slate`) omits `<doc>.md` for a full re-synthesis.
  - **`fresh_section`:** Starts a brand-new Writer session for `targetSection`, providing frozen preceding and following sections for voice continuity and splicing the result in place.
- **Allowed tools:** None by default. When `writer.allowCodeRead: true` is opted in, grants bounded read-only repo tools (`read_file`, `glob_files`, `grep_files`).
- **Forbidden inputs:** Coding-agent system prompts, STE reference rules, and Curator multi-turn debug history.
- **Missing-information escape hatch:** If critical facts, links, or snippets are missing, the Writer outputs a fenced `proser-needs-info` JSON block without modifying `<doc>.md`. Trailing advisory `<!-- proser:gaps [...] -->` comments are stripped before writing and surfaced in the result.

### Role 3: Optional Review Passes (non-blocking by default)

- **Blind Cold-Reader (`coldReader`):** Receives `<doc>.md` only (blind to brief, code, and chat history). Flags `blocking-friction`, `unearned-jargon`, `cadence-drop`, or `ok`.
- **Factual Verifier (`verifier`):** Receives `<doc>.md`, `.scan.json`, `.facts.json`, and read-only repo tools. Checks stated claims, commands, flags, defaults, and links (`verified`, `stale`, `unshipped`, `broken-link`, `uncertain`) without critiquing voice.
- **Non-blocking default:** `reviseDocument` records review verdicts in `.proser/verdicts/<doc-slug>.json` and returns them alongside `postScan.lintIssues` without auto-mutating `<doc>.md`. Setting `review.autoRepair: true` enables a single bounded factual repair cycle.

## 3. Host integration contract (MCP and Coordinator Skill)

When a host coding agent drives Proser:

1. **Forward user feedback verbatim** in `raw_user_feedback` without rewriting tone or pacing notes into checklists.
2. **Supply known behavioral facts** in `verified_facts` when recent code changes affect the document.
3. **Answer `needs_research` yields economically:** If `proser_revise` returns `directive.mode === "needs_research"` with `researchQuestions`, the host coding agent answers those concrete mechanical questions using its own repo tools and re-calls `proser_revise` with the answers in `verified_facts`.
4. **Expose lifecycle control:** Both CLI (`--continue`, `--fresh`, `--clean-slate`, `--section`, `--research-mode`) and MCP (`writer_lifecycle`, `target_section`, `research_mode`) let the caller override Writer lifecycle and research mode directly.
5. **Surface review findings honestly:** Report `postScan.lintIssues`, `verdicts`, and `writerGaps` without manually patching disclaimers into `<doc>.md`.
