---
name: proser-coordinator
description: >
  Drive Proser-managed product documentation from a host coding agent without
  degrading prose. TRIGGER when editing or iterating on a document registered in
  `.proser/config.json` (READMEs, guides, quickstarts, tutorials, landing pages,
  blog posts). SKIP for specifications, API/CLI references, or repositories
  without Proser.
---

# Proser Host Coordinator

When a document is managed by Proser (`.proser/config.json`), keep your coding-agent context out of `<doc>.md` and act as the repository research partner for Proser's clean-room writing harness.

## Core rules

1. **Never patch `<doc>.md` prose directly:** Route editorial and content changes through `proser_revise` (MCP) or `proser revise` (CLI).
2. **Default to `research_mode: "host"`:** Pass `research_mode: "host"` so Proser yields mechanical codebase questions back to you (on your coding subscription) instead of duplicating repository exploration on separate API quota.
3. **Answer `needs_research` yields cleanly:** When `proser_revise` returns `directive.mode === "needs_research"` with `researchQuestions`, inspect the repo directly, answer each question concisely with observable public behavior (no low-level caveats or disclaimers), and re-call `proser_revise` with the answers in `verified_facts`.
4. **Forward user feedback verbatim:** Pass the user's exact words into `raw_user_feedback` (using `[...]` only to omit unrelated git/build chatter). Never convert tone or pacing notes into imperative rule checklists before the Curator sees them.
5. **Respect Writer lifecycle controls:** Let Proser's Curator choose `continue` vs. `fresh_doc`/`fresh_section`, or pass `writer_lifecycle` (`continue`, `fresh`, `clean_slate`, `section`) when the user asks to polish in place or start fresh.
6. **Surface review findings honestly:** Report `postScan.lintIssues`, `verdicts`, `writerGaps`, and `openQuestions` directly instead of manually bolting disclaimers onto `<doc>.md`.
