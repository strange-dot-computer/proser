export interface BootstrapPromptOptions {
  repoName?: string;
  existingGuides?: Partial<Record<"product" | "plans" | "editorial" | "taste", string>>;
}

const PRODUCT_GUIDE_SPEC = `Record schematic ground truth in dry, factual Markdown. Use short entries for product facts, reader knowledge, terminology, and scope boundaries. Exclude reusable pitch paragraphs and mandatory section inventories.

### \`.proser/PRODUCT.md\` (Product identity and reader bar)
Synthesize what every documentation thread needs to know without the author re-teaching it:
- **Product wedge:** What the product actually does, the concrete problem it solves, and how it differs from obvious alternatives.
- **Target reader bar:** Who reads these docs, what engineering knowledge they already bring, and what does not need basic explanation.
- **Core mental models:** The 3 to 6 enduring concepts, terms, or architectural boundaries that anchor the docs, using the repository's exact terminology.
- **Non-negotiables:** Settled positioning commitments, scope boundaries, or claims the docs must keep accurate (grounded in inspected README, docs, site nav, AGENTS.md, and code).
- Keep it under 60 lines of crisp, factual Markdown. Never invent capabilities, benchmarks, or roadmap promises not verified in the inspected files.`;

const PLANS_GUIDE_SPEC = `### \`.proser/PLANS.md\` (Editorial brief and plan conventions)
Inspect whether the repository already maintains internal briefs, specs, content plans, or doc guides (for example under \`docs/internal/\`, \`docs/specs/\`, or site config):
- If the repository has existing editorial plan or brief conventions, document where those files live, how they are structured, and how new briefs should match them (including binding existing in-repo plans via \`configure_doc\` rather than duplicating them).
- If no in-repo brief convention exists, define a lightweight, optional brief convention: short bullets separating settled invariants (\`## Locked invariants\`) from the current framing and section arc (\`## Active angle\`).
- Keep plans optional and freeform; never prescribe a rigid mandatory template or negative-constraint feedback logs.`;

const EDITORIAL_AND_TASTE_SPEC = `Distill cross-document boundaries for Editorial and a shared voice orientation for every surface.

### \`.proser/EDITORIAL.md\` and \`.proser/TASTE.md\` (Cross-doc craft patterns)
Compare **multiple** existing docs across different surfaces (such as README, conceptual guides, quickstarts, and site navigation) rather than generalizing from a single page:
- **\`.proser/EDITORIAL.md\`** (editorial judgment for this repo): Document how pages divide responsibility across the docs site, how topics hand off via links, what belongs at high altitude vs. deep reference, and which local terminology or framing traps to watch for.
- **\`.proser/TASTE.md\`** (distilled voice and prose craft): Write two to three tight, connected paragraphs that establish the voice posture, the relationship with the reader, and what takes priority when goals collide. Include one or two brief live voice samples drawn from the strongest docs. Keep the guidance in prose and leave atomic defects and bans to REVIEW.md.
- **Anti-mimicry discipline:** Never prescribe copying one page's outline, heading sequence, or section template across other docs. Actively filter out leftover LLM tics found in existing drafts (throat-clearing openers, synthetic antithesis, staccato slogans, bolted-on disclaimers, or redundant overview lists) instead of codifying them as house style.
- Keep EDITORIAL.md concise and scannable (roughly 20 to 50 lines).`;

const GROUNDING_RULES = `Grounding and synthesis rules:
- Inspect the repository's directory-grouped markdown inventory, site navigation or config files, internal briefs or plans, README, AGENTS.md (when present), and top-level layout before writing.
- Synthesize only the guide files listed in \`requested\` (if \`requested\` is empty, omit guide fields and return only \`documents\` and \`scan\`).
- In \`submit_workspace_guides\`, return \`documents\` for the authored documentation targets (including monorepo site docs such as \`packages/<site>/src/content/documentation/*.md\` and package references) with clean short \`slug\`s, repo-relative \`target\`, \`surface\`, and 1-to-1 bound \`plan\` paths whenever in-repo briefs exist. Exclude archival, research, transcript, and point-in-time benchmark folders from \`documents\` and add their globs to \`scan.exclude\`. Only emit real repo-relative markdown paths present in the workspace.
- Ground every claim in inspected files. When evidence is thin or ambiguous, state the uncertainty briefly or omit the claim rather than padding with generic advice.
- Preserve existing human-edited rules when updating an existing \`.proser/\` guide; integrate new findings cleanly instead of appending contradicting notes.
- Omit Unicode em dashes everywhere.`;

function formatExistingGuides(
  existingGuides?: BootstrapPromptOptions["existingGuides"],
): string {
  if (!existingGuides) return "";
  const entries = Object.entries(existingGuides).filter(
    ([, content]) => typeof content === "string" && content.trim().length > 0,
  );
  if (entries.length === 0) return "";
  const rendered = entries
    .map(([name, content]) => `#### Existing ${name.toUpperCase()}.md\n${content!.trim()}`)
    .join("\n\n");
  return `\n\n## Existing .proser/ guides to preserve and refine\n${rendered}`;
}

export function buildBootstrapWorkspacePrompt(options?: BootstrapPromptOptions): string {
  const repoLabel = options?.repoName ? ` for "${options.repoName}"` : "";
  const existing = formatExistingGuides(options?.existingGuides);

  return `You are bootstrapping Proser's \`.proser/\` editorial workspace${repoLabel} from the repository's existing documentation, site configuration, internal plans, and codebase layout.

Synthesize four crisp, high-signal Markdown files:

${PRODUCT_GUIDE_SPEC}

${PLANS_GUIDE_SPEC}

${EDITORIAL_AND_TASTE_SPEC}

${GROUNDING_RULES}${existing}`;
}

export function buildBootstrapProductPrompt(options?: BootstrapPromptOptions): string {
  const repoLabel = options?.repoName ? ` for "${options.repoName}"` : "";
  const existing = formatExistingGuides(
    options?.existingGuides?.product ? { product: options.existingGuides.product } : undefined,
  );

  return `You are synthesizing \`.proser/PRODUCT.md\`${repoLabel} from the repository's README, existing docs, site navigation, AGENTS.md (when present), and repository layout.

${PRODUCT_GUIDE_SPEC}

${GROUNDING_RULES}${existing}`;
}

export function buildBootstrapPlansPrompt(options?: BootstrapPromptOptions): string {
  const repoLabel = options?.repoName ? ` for "${options.repoName}"` : "";
  const existing = formatExistingGuides(
    options?.existingGuides?.plans ? { plans: options.existingGuides.plans } : undefined,
  );

  return `You are synthesizing \`.proser/PLANS.md\`${repoLabel} from the repository's existing internal briefs, content plans, specs, and docs layout.

${PLANS_GUIDE_SPEC}

${GROUNDING_RULES}${existing}`;
}

export function buildBootstrapEditorialAndTastePrompt(options?: BootstrapPromptOptions): string {
  const repoLabel = options?.repoName ? ` for "${options.repoName}"` : "";
  const existing = formatExistingGuides({
    ...(options?.existingGuides?.editorial ? { editorial: options.existingGuides.editorial } : {}),
    ...(options?.existingGuides?.taste ? { taste: options.existingGuides.taste } : {}),
  });

  return `You are synthesizing \`.proser/EDITORIAL.md\` and \`.proser/TASTE.md\`${repoLabel} by comparing multiple existing documentation files across the repository.

${EDITORIAL_AND_TASTE_SPEC}

${GROUNDING_RULES}${existing}`;
}
