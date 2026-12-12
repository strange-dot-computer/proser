# Proser Architecture Specification

Status: `draft` (greenfield sandbox; breaking schema and CLI changes are accepted before v0.1).

This specification defines the enduring architecture, domain boundaries, state model, execution envelope, and initial implementation slice for **Proser**: a writing harness for reader-facing technical product documentation (READMEs, getting-started guides, conceptual guides, tutorials, and landing pages).

Boundaries, authority rules, role firewalls, and invariants in this document are binding. Internal package layout, helper modules, and local TypeScript types remain implementation choices.

## 1. Problem and outcome

Iterative documentation writing inside general-purpose coding agents degrades over turns for four structural reasons:

1. **Multi-turn anchoring and context rot:** Models anchor to early drafts and accumulate overlapping, reactive micro-constraints across turns.
2. **Coding-harness contamination:** Coding agents inject repository rules, git/test workflows, raw source files, and reference-style technical compliance profiles (such as STE clause-splitting and safety-qualification rules) into the writer's context.
3. **Research-vs-prose collision:** Auditing source code for edge cases rewards paranoia and exhaustive caveats; writing readable product prose requires confident omission and natural rhythm.
4. **Over-reasoning prose:** High-autonomy coding models running at high reasoning effort talk themselves out of direct prose and into defensive disclaimers and staccato axiom chains.

Proser solves this by externalizing editorial intent into a moderated document plan on disk (`.proser/`), enforcing strict tool and context firewalls between five roles, and compiling prose in a stateless zero-context pass with per-role provider and reasoning-effort routing (supporting economical `openai-codex` OAuth subscriptions alongside any `pi-ai` backend).

## 2. Target architecture and initial slice

### Enduring architecture

```text
  [Host Agent: agy / Claude Code / Codex]      [Human in interactive pi]
                     │                                     │
                     │ MCP tool or CLI                     │ direct session
                     ▼ (verbatim feedback + facts)         ▼ (/tree, /fork)
  ┌──────────────────────────────────────────────────────────────────────────┐
  │                        PROSER CORE ENGINE                                │
  │                                                                          │
  │  Stage 0: Static Scanner (deterministic, 0 LLM tokens)                   │
  │   └─► writes .proser/facts/<doc>.scan.json                               │
  │                                                                          │
  │  Stage 1: Code Researcher (read-only repo access, med/high reasoning)    │
  │   └─► answers targeted questions -> .proser/facts/<doc>.facts.json       │
  │                                                                          │
  │  Stage 2: Editorial Planner (stateful moderator, 1 session per doc)      │
  │   └─► reconciles feedback -> writes .proser/plans/<doc>.plan.md          │
  │   └─► CANNOT write target <doc>.md                                       │
  │                                                                          │
  │  Stage 3: Zero-Context Writer (stateless compiler, low/off reasoning)    │
  │   └─► reads ONLY <doc>.plan.md + lean prose prompt (+ locked neighbors   │
  │       in section mode) -> writes target <doc>.md                         │
  │                                                                          │
  │  Stage 4: Independent Revalidation (read-only, structured verdicts)      │
  │   ├─► Factual Verifier (code-grounded, med reasoning)                    │
  │   └─► Blind Cold-Reader (plan-blind & code-blind, low reasoning)         │
  │   └─► writes .proser/verdicts/<doc>.json -> fed back to Planner only     │
  └──────────────────────────────────────────────────────────────────────────┘
```

### Initial implementation slice (v0.1)

The initial vertical slice proves the full loop on a single target document (such as a repository `README.md` or guide) end to end:

1. `.proser/` workspace initialization and config loader (`pi-ai` provider routing including `openai-codex` OAuth and API-key providers, with per-role model and `reasoning` effort overrides).
2. Deterministic `scan` stage extracting basic repo facts (package manifests, binaries/exports, relative doc links, markdown structural lints).
3. Core pipeline: `Code Researcher` (read-only tool call from Planner), `Editorial Planner` (persisted per-doc session updating `<doc>.plan.md`), and `Zero-Context Writer` (Full and Section compile modes).
4. Independent `Factual Verifier` and `Blind Cold-Reader` emitting structured verdict JSON back to the Planner.
5. Headless CLI (`proser init`, `proser scan`, `proser plan`, `proser compile`, `proser revise`, `proser verify`, `proser cold-read`) plus a thin MCP server exposing the same operations to host coding agents, paired with a host coordinator skill.

### Future features / Deferred

- Interactive `pi` extension package exposing `/compile`, `/research`, `/cold-read`, and `/tree` navigation over the same `.proser/` workspace.
- Multi-document site-graph awareness (cross-page deferral validation across an entire `docs/` tree, checking that every deferred topic actually exists at its target link).
- Automated runnable code-snippet execution inside isolated containers or sandboxes.
- Multi-account OAuth quota pooling and telemetry dashboards.

## 3. Domain and responsibility boundaries

### Role matrix

| Role | Primary responsibility | Allowed inputs / tools | Forbidden actions | Default reasoning |
| :--- | :--- | :--- | :--- | :--- |
| **Host Agent** (external caller) | Collects user intent during normal engineering work; forwards verbatim feedback and optional factual deltas via MCP/CLI | Proser MCP tools / CLI; user conversation | Patching managed `<doc>.md` prose directly; rewriting user prose feedback into checklists | Caller's own |
| **Static Scanner** | Deterministic extraction of repo metadata, links, and mechanical checks | Local filesystem (read-only) | Any LLM call; editing files | None (0 tokens) |
| **Code Researcher** | Investigates targeted factual questions against source code and translates findings into user-facing fact cards and minimal runnable snippets | Read-only repo tools (`read`, `grep`, `glob`, safe inspection commands); `.scan.json` | Exposing internal compiler/AST jargon as prose requirements; editing `<doc>.plan.md` or `<doc>.md` | Medium to High |
| **Editorial Planner** | Stateful moderator per document; interprets feedback, protects scope/Core-Takeaway budget, updates `<doc>.plan.md`, triggers research, decides Full vs. Section compile | `<doc>.plan.md`, `<doc>.md` (read-only), `.facts.json`, `.verdicts.json`, `research_code` tool, Planner session history | Editing `<doc>.md` directly; appending raw feedback logs or `"Do not..."` lists into the plan | Medium |
| **Zero-Context Writer** | Stateless prose compiler; renders fluent, confident documentation from the plan | `<doc>.plan.md`, lean positive prose prompt, optional single voice exemplar, frozen peer sections (Section mode only) | Reading source code (`src/`), seeing Planner chat history, seeing prior failed drafts of the target section, loading STE/coding prompts | Off to Low |
| **Factual Verifier** | Revalidates claims, commands, flags, defaults, and links in `<doc>.md` against repo state | `<doc>.md`, `.scan.json`, read-only repo tools | Editing `<doc>.md` or `<doc>.plan.md`; critiquing prose voice | Medium |
| **Blind Cold-Reader** | Simulates an impatient first-time reader scanning `<doc>.md` for friction, unearned jargon, or robotic cadence | `<doc>.md` ONLY (blind to plan, code, and chat history) | Reading `<doc>.plan.md` or `src/`; editing any file | Low |

### Cross-domain isolation

```text
Host Coding Agent                 Proser MCP / CLI                 Zero-Context Writer
(dirty dev context)               (boundary adapter)               (clean prose context)

verbatim user feedback ---------> sanitize routing/meta ---------> NEVER receives raw feedback;
+ optional factual notes          only; pass raw user words        receives ONLY compiled
                                  to Editorial Planner             <doc>.plan.md + prose prompt
```

- **No cross-contamination into the Writer:** The Writer process is constructed from a fresh message array containing only the lean prose system prompt, `<doc>.plan.md`, and (in Section mode) frozen neighbor text. It receives zero tool definitions that can read repository source files.
- **No direct prose writes from verification or planning:** Verdicts from the Factual Verifier and Blind Cold-Reader flow into `.proser/verdicts/<doc>.json` and are consumed by the Editorial Planner on the next moderation step.

## 4. Authority vs. derived projections

All persistent state lives inside `.proser/` in the target repository (or a configurable state root). Every stage reads and writes files on disk so runs are inspectable, diffable, and resumable across any host.

| Artifact | Path | Authority status | Owner |
| :--- | :--- | :--- | :--- |
| **Harness config** | `.proser/config.json` (plus user global `~/.config/proser/config.json`) | Authoritative configuration | Human / repo |
| **Document plan** | `.proser/plans/<doc-slug>.plan.md` | **Authoritative editorial intent** | Editorial Planner (human-editable) |
| **Static scan snapshot** | `.proser/facts/<doc-slug>.scan.json` | Derived, rebuildable from repo | Static Scanner |
| **Verified fact cards** | `.proser/facts/<doc-slug>.facts.json` | Derived, commit-SHA-pinned evidence | Code Researcher |
| **Planner session log** | `.proser/sessions/<doc-slug>.jsonl` | Auxiliary working history (disposable; rebuildable from `<doc>.plan.md`) | Editorial Planner |
| **Verification verdicts** | `.proser/verdicts/<doc-slug>.json` | Derived audit snapshot for latest compile | Verifier + Cold-Reader |
| **Compiled document** | `<target-path>` (e.g. `README.md`, `docs/getting-started.md`) | **Derived prose projection** (with human-edit reconciliation) | Zero-Context Writer |

### Projection and human-edit reconciliation rules

- **Plan wins on full compile:** Deleting `.proser/sessions/<doc-slug>.jsonl` loses zero editorial intent because `<doc>.plan.md` holds all settled decisions, Core Takeaways, Preserved anchors, Deferrals, and verified snippets.
- **Adopt vs. fresh initialization:** When `<doc>.plan.md` does not exist yet, Proser auto-selects `adopt` mode if `<doc>.md` already exists (reconstituting existing sections, proof artifacts, and verbatim brand/legal elements into `## Preserved anchors` before applying changes) or `fresh` mode when authoring from scratch. Callers can override this explicitly via `--init-mode adopt|fresh`.
- **Direct human edits to `<doc>.md`:** If a human edits `<doc>.md` directly between Proser runs, the harness hashes the last compiled output in `.proser/state.json`. Before overwriting a manually modified `<doc>.md`, Proser detects the drift and asks the Planner to absorb any intentional structural/factual changes into `<doc>.plan.md` (or defaults to Section compile to preserve untouched human-edited sections).

## 5. Execution envelope and failure treatment

### `proser revise` execution sequence

```text
proser revise <doc> --feedback "<verbatim user text>" [--facts "<optional>"]
  1. Acquire per-doc lock (.proser/locks/<doc-slug>.lock)
  2. Check target <doc>.md hash against last compiled hash (detect manual edits)
  3. Run Static Scanner if repo HEAD or tracked manifest inputs changed
  4. Invoke Editorial Planner (resuming per-doc session with latest <doc>.plan.md + scan/facts)
       4a. Planner optionally calls research_code(question) -> runs isolated Code Researcher
       4b. Planner updates <doc>.plan.md in place (atomic write via temp file + rename)
       4c. Planner emits compile directive: { mode: "full" | "section" | "none", targetSection?, questions? }
  5. If compile directive is "none" (Planner needs a human scope decision):
       release lock and return plan diff + questions to caller without touching <doc>.md
  6. Invoke Zero-Context Writer (brand-new stateless run; no tools; no chat history)
       6a. Write rendered output to <doc>.md atomically and record compiled hash
  7. Run post-compile checks (unless --skip-verify):
       7a. Factual Verifier -> writes factual verdicts to .proser/verdicts/<doc-slug>.json
       7b. Blind Cold-Reader -> appends cold-read verdicts to .proser/verdicts/<doc-slug>.json
  8. If Factual Verifier reports any `stale` or `unshipped` verdict (bounded to 1 auto-repair cycle):
       pass verdict back to Planner -> update plan/facts -> re-compile affected section
  9. Release lock and return structured summary (plan diff, doc diff, verdicts, open questions)
```

### Failure and edge-case treatment

| Failure or edge case | Treatment |
| :--- | :--- |
| Concurrent `proser` call on the same document | Reject immediately with lock-held error (or wait with short timeout); never interleave plan writes |
| User manually edited `<doc>.md` since last compile | Refuse silent overwrite in Full mode; either switch to Section mode on non-conflicting sections or surface diff to Planner for reconciliation |
| Planner tries to add a `"Do not..."` log or exceeds plan size budget | Reject plan write in deterministic plan linter (or warn Planner to re-synthesize concisely before compiling) |
| Model provider rate limit or OAuth token expiry (`openai-codex`) | Preserve committed `<doc>.plan.md` and `.facts.json` on disk; surface actionable auth/retry error without corrupting `<doc>.md` |
| Auto-repair loop fails to clear a factual verdict after 1 retry | Stop auto-looping; leave latest verified state intact and return remaining `stale`/`uncertain` verdicts to the caller |
| Cold-Reader flags friction after compile | Record verdict in `.proser/verdicts/<doc-slug>.json` and return in summary; do not auto-loop prose endlessly without Planner/user direction |

## 6. Provider and reasoning-effort configuration

Proser delegates all LLM transport and authentication to `pi-ai` (or compatible provider adapters) so any backend supported by `pi` works without custom vendor code.

Indicative configuration shape (`.proser/config.json`):

```json
{
  "defaults": {
    "provider": "openai-codex",
    "model": "gpt-5.4"
  },
  "roles": {
    "researcher": { "reasoning": "medium" },
    "planner":    { "reasoning": "medium" },
    "writer":     { "reasoning": "low" },
    "verifier":   { "reasoning": "medium" },
    "coldReader": { "reasoning": "low" }
  },
  "docs": {
    "readme": {
      "target": "README.md",
      "surface": "readme",
      "plan": ".proser/plans/readme.plan.md"
    }
  }
}
```

- **User-configured defaults (no hardcoded vendor/model):** Proser does not hardcode a default provider or model. Users configure `defaults` or per-role `provider`/`model` in `.proser/config.json` or `~/.config/proser/config.json`, or supply them at call time (`--provider`, `--model`, or MCP arguments); missing provider/model configuration fails fast with an actionable error.
- **Per-role override:** Any role may override `provider`, `model`, and `reasoning` (`none`, `low`, `medium`, `high`) independently.
- **No coding-harness wrapper:** When using `openai-codex`, Proser calls the model endpoint via `pi-ai` OAuth directly rather than shelling out to the opinionated Codex CLI coding prompt, avoiding coding-agent system-prompt leakage.

## 7. Core invariants

1. **Plan-first authority:** Every substantive prose change flows through `<doc>.plan.md` before compilation.
2. **Strict Writer amnesia:** The Zero-Context Writer never receives conversation history, raw feedback transcripts, source-code tools, or coding/STE compliance prompts.
3. **Read-only code access:** Neither the Code Researcher nor the Factual Verifier may modify repository source files or `<doc>.md`.
4. **No direct prose edits by Planner or critics:** The Editorial Planner edits only `<doc>.plan.md`; the Factual Verifier and Blind Cold-Reader emit structured verdicts only.
5. **Verbatim host forwarding:** Host agents pass raw user editorial feedback into Proser without rewriting it into imperative checklists.
6. **Bounded automation:** Automatic factual repair is capped at one cycle per `revise` invocation so the harness cannot spin in unbounded token loops.
7. **Backend agnosticism:** Core prompts and role contracts contain zero vendor-specific assumptions and work across reasoning and non-reasoning models.

## 8. Alternatives considered

| Alternative | Decision | Structural reason |
| :--- | :--- | :--- |
| **Single-agent skill only (`writing-product-docs` inside coding harness)** | Rejected as sole solution | Global coding rules, codebase reads, and multi-turn chat history remain in the writer's context window; quality still degrades over stacked revision rounds. |
| **Shelling out to Codex CLI / Claude Code CLI for the Writer** | Rejected for Writer role | Vendor coding CLIs inject large coding-agent system prompts and verification instincts that make consumer prose defensive and stiff, even when the underlying model can write cleanly. |
| **Pure Paseo subagents without a dedicated engine** | Deferred to prototyping only | Paseo subagents inherit host harness prompts and lack mechanical tool firewalls (preventing Writer `src/` access or Planner `<doc>.md` edits) and structured `.proser/` disk state. |
| **Always full-document zero-context re-compile** | Rejected as sole compile mode | Causes unnecessary wording churn in untouched sections the user already approved; Section compile with frozen neighbor context preserves approved prose without leaking chat baggage. |
| **Max reasoning effort across all roles (mirroring `deepsec`)** | Rejected | High reasoning improves code auditing (`researcher`, `verifier`) but degrades prose fluidity (`writer`) and makes cold-reader simulation unrealistically forgiving (`coldReader`). |

## 9. Open questions

1. **Plan file commitment policy:** Should `.proser/plans/*.plan.md` be committed to git by default (like Verdict's `docs/internal/guides/`) while `.proser/sessions/`, `.proser/facts/`, and `.proser/verdicts/` are gitignored? *Recommendation:* Commit `.proser/config.json` and `.proser/plans/*.plan.md`; gitignore `.proser/sessions/`, `.proser/facts/`, `.proser/verdicts/`, and `.proser/locks/`.
2. **`pi-ai` package integration vs. `pi` SDK runtime:** Should v0.1 depend directly on `@mariozechner/pi-ai` for lightweight direct model calls (simpler MCP startup, zero coding-agent defaults) and add an optional `pi` extension wrapper in v0.2, or embed `@mariozechner/pi-coding-agent` SDK from day one? *Recommendation:* Build the core engine on `pi-ai` directly for strict zero-scaffolding control and fast CLI/MCP startup, storing Planner sessions in `pi`-compatible JSONL so an interactive `pi` extension can attach cleanly in v0.2.
3. **Snippet verification scope in v0.1:** Should the Static Scanner execute shell/code snippets in v0.1 or restrict v0.1 to syntax/link/flag validation and defer sandboxed execution? *Recommendation:* Restrict v0.1 Static Scanner to deterministic manifest/export/link/flag checks and defer container snippet execution.

## 10. Acceptance direction (v0.1)

- Running `proser revise` across 5+ rounds of messy, stacked, and partially contradictory feedback on a real README (such as Protorip Registry Server's `README.md`) keeps `<doc>.plan.md` concise and free of appended feedback logs while producing fluent, non-staccato prose with zero unasked disclaimers.
- Inspecting the Zero-Context Writer's exact request payload proves zero chat history, zero `src/` tool definitions, and zero STE/coding-harness prompt injection.
- Swapping `roles.writer` between `openai-codex` (low reasoning) and a second `pi-ai` provider (such as Gemini or Anthropic) requires only a config change and produces passing prose without prompt edits.
- A host coding agent (`agy`) can drive an end-to-end revision via Proser's MCP server while staying inside its own session and forwarding verbatim user feedback.
- The Factual Verifier catches an intentionally injected wrong CLI flag or broken relative link in `<doc>.md` and triggers a clean plan-mediated fix without bolting an apologetic disclaimer onto the prose.
