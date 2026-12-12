---
name: proser-coordinator
description: >
  Drive Proser-managed product documentation from a host coding agent without
  degrading prose. TRIGGER when editing or iterating on a document registered in
  `.proser/config.json` (READMEs, guides, quickstarts, tutorials, landing pages).
  SKIP for specifications, API/CLI references, or repositories without Proser.
---

# Proser Host Coordinator

When a document is managed by Proser (`.proser/config.json`), treat Proser as the prose writer and keep your coding-agent context out of `<doc>.md`.

## Core rules

1. **Never patch `<doc>.md` prose directly:** Route editorial and content changes through `proser_revise` (MCP) or `proser revise` (CLI).
2. **Forward user feedback verbatim:** Pass the user's exact words into `raw_user_feedback`. Use `[...]` only to omit unrelated git, build, or harness chatter. Never rewrite user tone or pacing notes into imperative rule checklists before the Editorial Planner sees them.
3. **Supply factual deltas separately:** When your coding session changed public behavior, CLI flags, env vars, or defaults, pass a concise factual summary in `verified_facts` so the Planner updates the plan cleanly.
4. **Relay scope questions directly:** If `proser_revise` returns `directive.mode === "none"` with `openQuestions`, ask the user those questions verbatim and pass their reply back to `proser_revise`.
5. **Surface remaining verdicts honestly:** If `verdicts.factual` still contains `stale`, `unshipped`, or `broken-link` after Proser's single bounded auto-repair cycle, report the exact discrepancy to the user instead of manually bolting disclaimers onto `<doc>.md`.
