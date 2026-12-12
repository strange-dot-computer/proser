import { describe, expect, it } from "vitest";
import { lintPlan } from "../src/plan/linter.js";

const VALID_PLAN = `---
doc: README.md
surface: readme
target_length: concise
---

# Registry Server (Plan)

## Reader and job
- **Target reader:** Engineer evaluating a self-hosted Protobuf registry.
- **Assumed baseline (internal scoping only):** Familiar with Docker and buf CLI.
- **Page job:** Decide in under a minute whether Registry Server fits their stack.

## Opening beat
- **Lead capability or problem:** Drop-in self-hosted buf registry backed by one object bucket.
- **Primary payoff:** Zero database maintenance and fast upstream caching.

## Narrative arc and Core Truths

### Drop-in buf compatibility
- **Reader question:** Do I have to change my buf workflow?
- **Core truths:**
  - Standard buf push and buf dep update work without client patches.
  - Upstream modules cache locally on first read.
- **Proof artifact:** buf.yaml snippet
- **Boundary / handoff:** Link to docs/configuration.md

### One container, one bucket
- **Reader question:** What infrastructure do I need to run it?
- **Core truths:**
  - A single stateless container serves reads and writes.
  - S3-compatible object storage holds all module state.
- **Proof artifact:** docker run snippet
- **Boundary / handoff:** Link to docs/deployment.md

## Explicit Deferrals (do not include on this page)
- Production TLS termination -> docs/deployment.md

## Voice and register notes
- Peer engineer: calm, concrete, trusting self-evident flags.

## Verified facts and snippets
- Default port is 8080 (src/server.ts).
`;

describe("lintPlan", () => {
  it("passes a clean plan adhering to all hygiene invariants", () => {
    const result = lintPlan(VALID_PLAN);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it("rejects imperative H3 headings under Narrative arc and Core Truths", () => {
    const bad = VALID_PLAN.replace(
      "### Drop-in buf compatibility",
      "### Configure the buf client",
    );
    const result = lintPlan(bad);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === "imperative-heading")).toBe(true);
  });

  it("rejects negative-constraint graveyard sections", () => {
    const bad = `${VALID_PLAN}\n## Feedback history\n- Do not use em dashes\n`;
    const result = lintPlan(bad);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === "negative-graveyard")).toBe(true);
  });

  it("flags sections exceeding 4 Core Truths", () => {
    const crowded = VALID_PLAN.replace(
      "  - Upstream modules cache locally on first read.",
      [
        "  - Upstream modules cache locally on first read.",
        "  - Third truth here.",
        "  - Fourth truth here.",
        "  - Fifth truth overflows the budget.",
      ].join("\n"),
    );
    const result = lintPlan(crowded);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === "core-truth-overflow")).toBe(true);
  });

  it("rejects Unicode U+2014 em dashes in plans", () => {
    const bad = VALID_PLAN.replace(
      "Zero database maintenance and fast upstream caching.",
      "Zero database maintenance \u2014 just fast caching.",
    );
    const result = lintPlan(bad);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === "em-dash")).toBe(true);
  });
});
