import { describe, expect, it } from "vitest";
import { lintPlan } from "../src/plan/linter.js";

const FREEFORM_BRIEF = `# Registry Server Brief

## Audience
Engineers deciding in under a minute whether to self-host a buf registry.

## Notes
### Configure the buf client
- Lead with buf workflows before deployment details.
- Defer TLS setup to docs/getting-started.md.
`;

const STRICT_PLAN = `---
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
  it("warns on a wrapped prose beat while accepting locked invariants and fenced proof", () => {
    const line = "audience ".repeat(31).trim();
    const brief = `## Locked invariants\n- API integrators\n\n## Active angle\n- Current framing\n    - ${line}\n      ${line}\n\n~~~sh\n${line} ${line}\n~~~\n`;
    expect(lintPlan(brief, { requireDefaultSections: true })).toMatchObject({
      valid: true,
      warnings: [{ code: "prose-heavy", line: 6 }],
    });
  });

  it("allows freeform briefs by default while always rejecting negative-constraint graveyards", () => {
    const ok = lintPlan(FREEFORM_BRIEF);
    expect(ok.errors).toEqual([]);
    expect(ok.valid).toBe(true);

    const withGraveyard = `${FREEFORM_BRIEF}\n## Feedback history\n- Do not use disclaimers\n`;
    const bad = lintPlan(withGraveyard);
    expect(bad.valid).toBe(false);
    expect(bad.errors.some((e) => e.code === "negative-graveyard")).toBe(true);
  });

  it("enforces strict schema checks when opted in via lint options", () => {
    const strictOpts = {
      requireFrontmatter: true,
      requireDefaultSections: true,
      forbidImperativeHeadings: true,
      requireCoreTakeaways: true,
      forbidEmDash: true,
    };

    expect(lintPlan(STRICT_PLAN, strictOpts).valid).toBe(true);

    const badHeading = STRICT_PLAN.replace(
      "### Drop-in buf compatibility",
      "### Configure the buf client",
    );
    expect(
      lintPlan(badHeading, strictOpts).errors.some((e) => e.code === "imperative-heading"),
    ).toBe(true);

    const missingTakeaways = STRICT_PLAN.replace(
      `- **Core takeaways:**
  - Standard buf push and buf dep update work without client patches.
  - Upstream modules cache locally on first read.`,
      "- Plain bullet without structured takeaways.",
    );
    expect(
      lintPlan(missingTakeaways, strictOpts).errors.some(
        (e) => e.code === "missing-core-takeaways",
      ),
    ).toBe(true);

    const withEmDash = STRICT_PLAN.replace(
      "Zero database maintenance and fast upstream caching.",
      "Zero database maintenance \u2014 fast caching.",
    );
    expect(lintPlan(withEmDash, { forbidEmDash: false }).valid).toBe(true);
    expect(
      lintPlan(withEmDash, { forbidEmDash: true }).errors.some((e) => e.code === "em-dash"),
    ).toBe(true);
  });
});
