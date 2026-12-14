import { readFile, readdir, rm, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_HANDOFF_TOKENS,
  buildRecalibrationHandoff,
  buildRecalibratorSystemPrompt,
  serializeTranscriptForRecalibration,
  shouldSuggestRecalibration,
  type RecalibrationTranscriptTurn,
} from "../src/roles/recalibrator.js";
import type { LlmClient, LlmRequest, LlmResponse } from "../src/types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "proser-recalibrator-"));
  tempDirs.push(dir);
  return dir;
}

function buildFifteenTurnTonalReversalTranscript(): RecalibrationTranscriptTurn[] {
  return [
    { role: "user", content: "Let's rewrite docs/getting-started.md for senior engineers evaluating Verdict for CI." },
    { role: "assistant", content: "Agreed. I will anchor on senior engineers evaluating CI adoption and keep installation under 5 minutes." },
    { role: "user", content: "Locked: never explain what Docker is, keep the CLI command `verdict run --ci`, and link out to docs/config.md for schema details." },
    { role: "assistant", content: "Recorded those as locked invariants in the brief." },
    { role: "user", content: "First draft feels too essayistic and slow to get to the command." },
    { role: "assistant", content: "I will dispatch a tighter pass with shorter sentences." },
    { role: "user", content: "Now it's way too choppy and staccato, reads like a checklist." },
    { role: "assistant", content: "Let me smooth out the transitions and expand the opening context." },
    { role: "user", content: "You brought back the essay preamble! Drop the throat-clearing." },
    { role: "assistant", content: "Trimming the opening paragraph back to one sentence." },
    { role: "user", content: "And don't repeat 'Verdict' at the start of every bullet, it sounds robotic." },
    { role: "assistant", content: "Rewriting the bullets to vary openers." },
    { role: "user", content: "Wait, why did the latest draft add a disclaimer about Docker Desktop licensing? We never asked for that." },
    { role: "assistant", content: "Good catch, removing the Docker disclaimer." },
    { role: "user", content: "We're going in circles on tone. Let's reset with fresh eyes while keeping our settled structure." },
  ];
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Recalibrator editorial handoff", () => {
  it.each(["  ", "## 1. Invariants\n## 2. Traps\n## 3. Next move"])(
    "rejects a recalibration without usable content (%j)",
    async (text) => {
      const repoRoot = await makeTempDir();
      await expect(buildRecalibrationHandoff({
        repoRoot,
        transcript: [],
        llm: { complete: async () => ({ text, toolCalls: [], stopReason: "stop" }) },
      })).rejects.toThrow(/no usable handoff/i);
      await expect(readdir(path.join(repoRoot, ".proser", "state", "handoffs")))
        .rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("distills a 15-turn tonal-reversal transcript in a fresh read-only call and persists the handoff", async () => {
    const repoRoot = await makeTempDir();
    const requests: LlmRequest[] = [];
    const fakeLlm: LlmClient = {
      async complete(req: LlmRequest): Promise<LlmResponse> {
        requests.push(req);
        return {
          text: [
            "## 1. Locked user invariants & settled product truths",
            "- Audience: senior engineers evaluating Verdict for CI.",
            "- Never explain what Docker is.",
            "- Canonical CLI command: `verdict run --ci`.",
            "- Defer schema details to `docs/config.md`.",
            "",
            "## 2. Traps & dead ends from prior thread",
            "- Tonal whiplash: overcorrected from essayistic preamble into choppy staccato bullets, then swung back to throat-clearing.",
            "- Unsolicited disclaimer creep: inserted a Docker Desktop licensing caveat that the user never requested.",
            "",
            "## 3. Current document state & immediate next move",
            "- Target document: `docs/getting-started.md`",
            "- Editorial brief: `.proser/plans/docs-getting-started.plan.md`",
            "- Next move: rotate to a fresh Writer pass opening directly on `verdict run --ci` with natural peer-engineer cadence.",
          ].join("\n"),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const result = await buildRecalibrationHandoff({
      transcript: buildFifteenTurnTonalReversalTranscript(),
      targetDoc: {
        path: "docs/getting-started.md",
        surface: "quickstart",
        content: "# Getting Started\n\nRun `verdict run --ci`.\n",
      },
      plan: {
        path: ".proser/plans/docs-getting-started.plan.md",
        content: "## Locked invariants\n- Senior engineers evaluating CI\n- Canonical command: `verdict run --ci`\n",
      },
      shadowRubric: "- Axis: cadence (too staccato <-> too essayistic); sweet spot: direct peer-engineer prose.",
      mode: "diagnostic",
      userNote: "Keep the command above the fold.",
      repoRoot,
      now: new Date("2026-12-13T08:30:00.000Z"),
      llm: fakeLlm,
    });

    expect(requests).toHaveLength(1);
    expect(requests[0].tools).toEqual([]);
    expect(requests[0].messages).toHaveLength(1);
    expect(requests[0].maxTokens).toBeGreaterThanOrEqual(16_384);
    expect(requests[0].messages[0].content).toContain("verdict run --ci");
    expect(requests[0].messages[0].content).toContain("docs/getting-started.md");
    expect(requests[0].messages[0].content).toContain("too staccato <-> too essayistic");
    expect(requests[0].messages[0].content).toContain("Keep the command above the fold.");

    expect(result.mode).toBe("diagnostic");
    expect(result.estimatedTokens).toBeLessThanOrEqual(MAX_HANDOFF_TOKENS);
    expect(result.handoff).toContain("## 1. Locked user invariants & settled product truths");
    expect(result.handoff).toContain("## 2. Traps & dead ends from prior thread");
    expect(result.handoff).toContain("## 3. Current document state & immediate next move");
    expect(result.handoff).toContain("verdict run --ci");
    expect(result.handoff).toContain("Tonal whiplash");

    expect(result.relativeHandoffPath).toBe(
      ".proser/state/handoffs/docs-getting-started-20261213-083000.md",
    );
    expect(result.handoffPath).toBe(
      path.join(repoRoot, ".proser/state/handoffs/docs-getting-started-20261213-083000.md"),
    );
    const saved = await readFile(result.handoffPath!, "utf8");
    expect(saved.trim()).toBe(result.handoff.trim());
  });

  it("distinguishes diagnostic vs neutral framing for Hypothesis H5 while preserving Locked Invariants in both", () => {
    const diagnosticPrompt = buildRecalibratorSystemPrompt("diagnostic");
    const neutralPrompt = buildRecalibratorSystemPrompt("neutral");

    // Both require the 3 sections and strict preservation of Locked Invariants
    for (const prompt of [diagnosticPrompt, neutralPrompt]) {
      expect(prompt).toContain("## 1. Locked user invariants & settled product truths");
      expect(prompt).toContain("## 2. Traps & dead ends from prior thread");
      expect(prompt).toContain("## 3. Current document state & immediate next move");
      expect(prompt).toContain("3,000 tokens");
      expect(prompt).toMatch(/verbatim|never discard/i);
    }

    // Diagnostic actively diagnoses multi-turn ruts/overcorrections with anti-sycophancy guard
    expect(diagnosticPrompt).toMatch(/overcorrect|trapped|rut/i);
    expect(diagnosticPrompt).toMatch(/sycophant|settled decisions/i);

    // Neutral avoids adversarial fault-finding framing
    expect(neutralPrompt).toMatch(/neutral|non-adversarial|objective/i);
    expect(neutralPrompt).not.toEqual(diagnosticPrompt);
  });

  it("preserves a valid handoff beyond the soft target without dropping any sections", async () => {
    const lockedLine = "- INVARIANT_TOKEN_ALPHA: Never rename `proser_dispatch_writer` or add Docker prerequisites.";
    const oversizedSection2 = Array.from(
      { length: 220 },
      (_, i) => `- Dead end #${i}: repeated verbose explanation of a minor wording oscillation in paragraph ${i}.`,
    ).join("\n");

    const fakeLlm: LlmClient = {
      async complete(): Promise<LlmResponse> {
        return {
          text: [
            "## 1. Locked user invariants & settled product truths",
            lockedLine,
            "",
            "## 2. Traps & dead ends from prior thread",
            oversizedSection2,
            "",
            "## 3. Current document state & immediate next move",
            "- Target document: `README.md`",
            "- Editorial brief: `.proser/plans/readme.plan.md`",
            "- Next move: tighten the opening paragraph.",
          ].join("\n"),
          toolCalls: [],
          stopReason: "stop",
        };
      },
    };

    const result = await buildRecalibrationHandoff({
      transcript: "User: keep it crisp.",
      targetDoc: "README.md",
      plan: ".proser/plans/readme.plan.md",
      llm: fakeLlm,
    });

    expect(result.estimatedTokens).toBeGreaterThan(MAX_HANDOFF_TOKENS);
    expect(result.handoff).toContain(oversizedSection2);
    expect(result.handoff).toContain(lockedLine);
    expect(result.handoff).toContain("README.md");
    expect(result.handoff).toContain("## 3. Current document state & immediate next move");
  });

  it("serializes Pi session entries cleanly, omits thinking blocks, truncates huge tool results, and preserves head+tail on long transcripts", () => {
    const hugeToolText = "X".repeat(20_000);
    const entries = [
      {
        type: "message",
        message: {
          role: "user",
          content: "EARLY_INVARIANT: Keep README under 300 words.",
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "SECRET_INTERNAL_THINKING" },
            { type: "text", text: "Checking the doc now." },
            { type: "toolCall", name: "proser_read_doc", arguments: { doc: "README.md" } },
          ],
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "proser_read_doc",
          content: [{ type: "text", text: hugeToolText }],
        },
      },
      ...Array.from({ length: 60 }, (_, i) => ({
        type: "message",
        message: {
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Middle turn ${i}: ${"discussion ".repeat(120)}`,
        },
      })),
      {
        type: "message",
        message: {
          role: "user",
          content: "LATE_PIVOT: Reset tone and start fresh.",
        },
      },
    ];

    const serialized = serializeTranscriptForRecalibration(entries, { maxChars: 6000 });
    expect(serialized).toContain("EARLY_INVARIANT: Keep README under 300 words.");
    expect(serialized).toContain("LATE_PIVOT: Reset tone and start fresh.");
    expect(serialized).not.toContain("SECRET_INTERNAL_THINKING");
    expect(serialized).toContain("proser_read_doc");
    expect(serialized).toContain("middle transcript chars omitted");
    expect(serializeTranscriptForRecalibration(entries.slice(0, 3))).toContain("truncated");
    expect(serialized.length).toBeLessThanOrEqual(6200);
  });

  it("suggests compaction at 65% of the window using the reported percentage when available", () => {
    expect(shouldSuggestRecalibration({ contextTokens: 80_000, contextWindow: 1_000_000 })).toBeNull();
    expect(shouldSuggestRecalibration({ contextTokens: 650_000, contextWindow: 1_000_000 }))
      .toBe("Context is at 65% (~650K / 1M). Run /compact if you want to summarize this thread.");
    expect(shouldSuggestRecalibration({ contextTokens: 680_000, contextWindow: 1_000_000, contextPercent: 30 }))
      .toBeNull();
    expect(shouldSuggestRecalibration({ contextPercent: 68 })).toContain("68%.");
  });

  it("uses the 250K fallback only without window or percentage data", () => {
    expect(shouldSuggestRecalibration({ contextTokens: 249_999 })).toBeNull();
    expect(shouldSuggestRecalibration({ contextTokens: 250_000, contextWindow: null, contextPercent: null }))
      .toBe("Context is at ~250K tokens. Run /compact if you want to summarize this thread.");
    expect(shouldSuggestRecalibration({ contextTokens: 260_000, contextPercent: 0 })).toBeNull();
    expect(shouldSuggestRecalibration({ contextTokens: 260_000, contextWindow: 0 })).toBeNull();
  });
});
