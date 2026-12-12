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

## Narrative arc and Core Takeaways

### Drop-in buf compatibility
- **Reader question:** Do I have to change my buf workflow?
- **Core takeaways:**
  - Standard buf push and buf dep update work without client patches.
  - Upstream modules cache locally on first read.
- **Proof artifact:** buf.yaml snippet
- **Boundary / handoff:** Link to docs/configuration.md

### One container, one bucket
- **Reader question:** What infrastructure do I need to run it?
- **Core takeaways:**
  - A single stateless container serves reads and writes.
  - S3-compatible object storage holds all module state.
- **Proof artifact:** docker run snippet
- **Boundary / handoff:** Link to docs/deployment.md

## Explicit Deferrals (do not include on this page)
- Production TLS termination -> docs/deployment.md

## Preserved anchors
- Keep the top logo HTML and bottom Apache-2.0 / trademark footer verbatim.

## Voice and register notes
- Peer engineer: calm, concrete, trusting self-evident flags.

## Verified facts and snippets
- Default port is 8080 (src/server.ts).
`;

describe("lintPlan", () => {
  it("passes a clean plan with Core Takeaways and Preserved anchors", () => {
    const result = lintPlan(VALID_PLAN);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it("rejects imperative H3 headings under Narrative arc and Core Takeaways", () => {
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

  it("flags sections exceeding 4 Core Takeaways", () => {
    const crowded = VALID_PLAN.replace(
      "  - Upstream modules cache locally on first read.",
      [
        "  - Upstream modules cache locally on first read.",
        "  - Third takeaway here.",
        "  - Fourth takeaway here.",
        "  - Fifth takeaway overflows the budget.",
      ].join("\n"),
    );
    const result = lintPlan(crowded);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === "core-takeaway-overflow")).toBe(true);
  });

  it("flags H3 sections missing a Core takeaways list", () => {
    const missing = VALID_PLAN.replace(
      `- **Core takeaways:**
  - Standard buf push and buf dep update work without client patches.
  - Upstream modules cache locally on first read.`,
      "- Plain bullet without structured takeaways.",
    );
    const result = lintPlan(missing);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === "missing-core-takeaways")).toBe(true);
  });

  it("respects configurable forbidEmDash option", () => {
    const withEmDash = VALID_PLAN.replace(
      "Zero database maintenance and fast upstream caching.",
      "Zero database maintenance \u2014 just fast caching.",
    );
    expect(lintPlan(withEmDash, { forbidEmDash: false }).valid).toBe(true);
    const strict = lintPlan(withEmDash, { forbidEmDash: true });
    expect(strict.valid).toBe(false);
    expect(strict.errors.some((e) => e.code === "em-dash")).toBe(true);
  });

  it("allows custom plan layouts when requireDefaultSections is false while still blocking feedback graveyards", () => {
    const customPlan = `---
doc: docs/tutorial.md
surface: tutorial
---

# Custom Tutorial Plan

## Learning steps

### Run your first migration
- Goal: verify database setup.
`;
    const ok = lintPlan(customPlan, {
      requireDefaultSections: false,
      forbidImperativeHeadings: false,
      requireCoreTakeaways: false,
    });
    expect(ok.valid).toBe(true);

    const withGraveyard = `${customPlan}\n## Feedback history\n- Do not hedge\n`;
    const bad = lintPlan(withGraveyard, {
      requireDefaultSections: false,
      forbidImperativeHeadings: false,
      requireCoreTakeaways: false,
    });
    expect(bad.valid).toBe(false);
    expect(bad.errors.some((e) => e.code === "negative-graveyard")).toBe(true);
  });
});
