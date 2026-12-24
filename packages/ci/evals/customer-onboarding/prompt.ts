import {
  type CorpusRepo,
  CUSTOMER_VERDICTS,
  type CustomerUserJourney,
  FALSE_CACHE_MISS_CATEGORIES,
  RECOMMENDED_ACTIONS
} from "./schema.ts"

export const EVALUATOR_AGENTS = ["codex-astra", "claude-fable", "gemini-neon"] as const
export type EvaluatorAgent = (typeof EVALUATOR_AGENTS)[number] | (string & {})

export interface CustomerPromptOptions {
  readonly evaluatorAgent?: EvaluatorAgent
  readonly smithersCiPackage?: string
  readonly publicDocsUrl?: string
  readonly commitsToMeasure?: number
}

const DEFAULT_PACKAGE_SPEC = "smithers-ci@1.0.0-rc.28"
const DEFAULT_DOCS_URL = "https://ci.smithers.sh"
const DEFAULT_COMMITS = 1

/**
 * Generates the strict Zero-Knowledge Customer-Persona Onboarding Prompt for an external
 * agent (Codex Astra / Claude Fable / Gemini Neon) impersonating a skeptical maintainer
 * of `repo` trying Smithers CI for the first time using ONLY public docs and CLI help.
 */
export const buildCustomerOnboardingPrompt = (
  repo: CorpusRepo,
  options: CustomerPromptOptions = {}
): string => {
  const evaluatorAgent = options.evaluatorAgent ?? "codex-astra"
  const packageSpec = options.smithersCiPackage ?? DEFAULT_PACKAGE_SPEC
  const publicDocsUrl = options.publicDocsUrl ?? DEFAULT_DOCS_URL
  const commits = options.commitsToMeasure ?? DEFAULT_COMMITS
  const warmupPlusMeasured = commits + 1

  const schemaExample = JSON.stringify(
    {
      repo: repo.repo,
      wave: repo.wave,
      ciTier: repo.ciTier,
      evaluatorAgent,
      evaluatedAt: "2026-12-18T00:00:00.000Z",
      zeroTouch: true,
      crashed: false,
      manualHacksRequired: false,
      verdict: "use",
      score1to5: 4,
      ecstatic: false,
      willingToPayMonthlyUsd: 0,
      metrics: {
        onboarding: { checkoutMs: 3500, installMs: 24000, planReadyMs: 62000, firstVerifiedMs: 105000 },
        baselineP50Ms: 12000,
        smithersP50Ms: 6000,
        baselineMeanMs: 12500,
        smithersMeanMs: 6400,
        baselineP95Ms: 18000,
        smithersP95Ms: 9500,
        speedupPct: 50,
        cacheHitRatePct: 72,
        mismatches: 0
      },
      falseCacheMissAutopsy: [
        {
          commitSha: "<40-char-or-short-sha>",
          editedPaths: ["README.md"],
          unexpectedlyReranTarget: "<job-or-target-name>",
          rootCauseInput: "<file-or-env-or-git-input-that-changed-hash>",
          category: "git_metadata"
        }
      ],
      recommendedAction: "smithers_engine_pr",
      actionSummary: "<concrete bug or PR summary, or 'No changes needed' if none_already_great>",
      frictionNotes: ["<concise honest friction item>"],
      highlights: ["<concise concrete win>"]
    },
    null,
    2
  )

  return [
    `# Blind Customer-Persona Onboarding Eval: ${repo.repo}`,
    ``,
    `## Role & Mindset`,
    `You are a **real, skeptical maintainer** of \`${repo.repo}\` (Wave ${repo.wave}, CI tier \`${repo.ciTier}\`, primary workflow \`${repo.workflow}\`, package manager \`${repo.packageManager}\`).`,
    `You are evaluating **Smithers CI** (\`${packageSpec}\`) for the very first time to decide honestly whether your team would **buy**, **use**, **maybe** revisit, **skip**, or reject it as **broken**.`,
    ``,
    `## Strict Zero-Knowledge & Isolation Rules`,
    `1. **Public info ONLY:** Rely strictly on public documentation (${publicDocsUrl}, npm README, and \`smithers-ci --help\`). Do NOT inspect Smithers internal source code, private benchmarks, internal PRs, or internal design docs.`,
    `2. **No insider patches:** Do NOT edit Smithers source code or invent undocumented workarounds to make your run look better. If onboarding requires ugly manual hacks, set \`manualHacksRequired: true\` and report them honestly.`,
    `3. **Untrusted sandbox discipline:** Execute strictly inside the provided isolated sandbox/host (never touch host secrets or forbidden repos).`,
    `4. **Honesty over cheerleading:** Be ruthlessly candid. Slowdowns, confusing errors, false cache misses, or exit-code mismatches are gold — report them verbatim.`,
    ``,
    `## Evaluation Protocol`,
    `1. Start a monotonic timer before checkout. Clone https://github.com/${repo.repo}.git inside the sandbox. HEAD is enough to plan. Include setup, inspection, edits and retries in elapsed times. Install ${packageSpec} once in a private directory outside the repo, verify its version, reuse it and record checkoutMs and installMs separately.`,
    `2. Optimize the build graph before replay. Trace scripts, workspaces, TypeScript references, tests, services and required checks. Use apply --check --json if supported, otherwise inventory --json and apply in a disposable copy. Review actual target labels, inputs, outputs and dependencies. Record omissions, opaque commands, safe splits and planReadyMs from the original start. Never delete checks to improve a score.`,
    `3. Prove equivalence in scratch with a body edit, a public type change and an intentional failure. With a parent available run --commits 1 --json on clean history. Verify the same jobs, tools, exits and outputs, no unexplained skips or mismatches. Record firstVerifiedMs from the same start. A pilot is diagnostic. Never attribute a scratch-only change to historical replay.`,
    `4. Stop on missing coverage, disagreement or setup failure. Report the blocker and elapsed time in frictionNotes, omit incomplete onboarding, and never invent timings. Keep slow results.`,
    commits === 1 ?
      "Use the verified pilot as the one measured pair. Label it diagnostic." :
      `Only after a verified pilot extend to --commits ${commits} --json with at least ${warmupPlusMeasured} first-parent commits including a separate warmup.`,
    `5. Measure paired baseline vs. Smithers CI wall-clock timings over the ${commits} measured commits: \`baselineP50Ms\`, \`smithersP50Ms\`, \`baselineMeanMs\`, \`smithersMeanMs\`, \`baselineP95Ms\`, \`smithersP95Ms\`, \`speedupPct\`, \`cacheHitRatePct\`, and \`mismatches\`.`,
    `6. **Mandatory False Cache Miss Autopsy:** For EVERY commit where a target unexpectedly re-ran despite \`editedPaths\` not affecting that target, inspect the recorded inputs/trace and append an entry to \`falseCacheMissAutopsy\` with:`,
    `   - \`commitSha\`: commit where the unexpected rerun happened`,
    `   - \`editedPaths\`: array of files modified in that commit`,
    `   - \`unexpectedlyReranTarget\`: exact job/target name`,
    `   - \`rootCauseInput\`: concrete file, env var, glob, or tool behavior that invalidated the key`,
    `   - \`category\`: one of ${FALSE_CACHE_MISS_CATEGORIES.map((c) => `\`"${c}"\``).join(", ")}`,
    ``,
    `## Hard 1–5 Scoring Rubric (Mechanically Enforced)`,
    `Your output will be rejected or capped if it violates any rule below:`,
    `- **Score <= 1 (Hard Cap):** Mandatory if Smithers CI crashed (\`crashed: true\`), had any exit-code/verdict mismatch (\`mismatches > 0\`), or \`verdict: "broken"\`.`,
    `- **Score <= 2 (Hard Cap):** Mandatory if net P50 wall-clock is not faster (\`smithersP50Ms >= baselineP50Ms\` or \`speedupPct <= 0\`) OR ugly manual hacks were required (\`manualHacksRequired: true\`).`,
    `- **Score 3:** Works cleanly without hacks and is modestly faster, or shows clear promise with fixable friction (\`verdict: "maybe"\` or \`"use"\`).`,
    `- **Score 4:** Clean zero-touch onboarding, materially faster, zero mismatches, clearly worth adopting (\`verdict: "use"\` or \`"buy"\`).`,
    `- **Score 5 (Strict Gate):** Allowed **ONLY** when \`ecstatic: true\` AND \`zeroTouch: true\` AND \`manualHacksRequired: false\` AND \`mismatches === 0\` AND \`speedupPct >= 40\` AND \`verdict\` is \`"buy"\` or \`"use"\`.`,
    `- **Verdict alignment:** Valid verdicts are ${
      CUSTOMER_VERDICTS.map((v) => `\`"${v}"\``).join(", ")
    }. \`"buy"\` requires \`score1to5 >= 4\` and \`willingToPayMonthlyUsd > 0\`.`,
    `- **Recommended action:** Choose one of ${
      RECOMMENDED_ACTIONS.map((a) => `\`"${a}"\``).join(", ")
    } and write a concrete \`actionSummary\` describing the highest-leverage onboarding prompt PR and/or Smithers engine PR.`,
    ``,
    `## Required Final Output`,
    `Return ONLY a single valid JSON object conforming exactly to \`CustomerEvalReport\`:`,
    "```json",
    schemaExample,
    "```"
  ].join("\n")
}

/**
 * Generates an end-to-end customer journey evaluation prompt for one of the 6 core journeys.
 */
export const buildJourneyPrompt = (
  journey: CustomerUserJourney,
  options: CustomerPromptOptions = {}
): string => {
  const evaluatorAgent = options.evaluatorAgent ?? "codex-astra"
  const publicDocsUrl = options.publicDocsUrl ?? DEFAULT_DOCS_URL

  return [
    `# End-to-End Customer Journey Eval: ${journey.title} (\`${journey.id}\`)`,
    ``,
    `**Evaluator Agent:** \`${evaluatorAgent}\``,
    `**Public Docs Entry:** ${publicDocsUrl}`,
    `**Persona:** ${journey.persona}`,
    ``,
    `## Objective`,
    journey.description,
    ``,
    `## Preconditions`,
    ...journey.preconditions.map((item) => `- ${item}`),
    ``,
    `## Steps to Execute`,
    ...journey.steps.map((step, index) => `${index + 1}. ${step}`),
    ``,
    `## Success Criteria`,
    ...journey.successCriteria.map((criterion) => `- [ ] ${criterion}`),
    ``,
    `## Automatic Failure Red Flags`,
    ...journey.failureRedFlags.map((flag) => `- ${flag}`),
    ``,
    `## Reporting Rules`,
    `- Record exact command transcripts, exit codes, and timings for every step.`,
    `- Do not mask failures or apply undocumented workarounds.`,
    `- Report whether all success criteria passed, any red flags triggered, and the concrete PR needed if anything failed.`
  ].join("\n")
}
