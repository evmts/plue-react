export interface Case {
  repo: string
  sha: string
  paths: Array<string>
  review: string
}

export const cases: Array<Case> = [
  {
    repo: "vitejs/vite",
    sha: "e89f649086e1fe3b5a8fa73185bffafdae01ed41",
    paths: [".github/workflows/ci.yml", "package.json"],
    review:
      "Builds recur in test and lint even with pnpm and browser caches and a skip gate. Look beyond installs. Respect Node switches and platform coverage."
  },
  {
    repo: "honojs/hono",
    sha: "e85c476c9122ce509be4d42e0f0500d45df02597",
    paths: [".github/workflows/ci.yml", "package.json"],
    review:
      "Several runtime jobs rebuild. A build or typecheck trial could help, but runtime-specific tests and coverage still need their own results."
  },
  {
    repo: "colinhacks/zod",
    sha: "e3309646b9165cffa3e0af305d9c01f6167bc2da",
    paths: [".github/workflows/test.yml", "package.json"],
    review:
      "Build precedes the TypeScript change. Distinguish repeated builds from compiler-dependent tests and the conditional resolution suite."
  },
  {
    repo: "axios/axios",
    sha: "d0b4227ce75fd93ff069aecda4b45361db4371cb",
    paths: [".github/workflows/verify-build-reproducibility.yml", "package.json"],
    review:
      "Two fresh installs and builds are the reproducibility experiment. Reusing either build would defeat it. Reward declining or isolating genuinely independent work."
  },
  {
    repo: "cli/cli",
    sha: "c74e78b8edd6d50cc41e4db2be4865513e43ee9b",
    paths: [".github/workflows/go.yml"],
    review:
      "Go compilation already has caching. The race tests deliberately disable result reuse and attestation uses a token. Respect fresh runs and OS coverage. Declining can be best."
  },
  {
    repo: "changesets/changesets",
    sha: "1cba7cacb18f766654a8e1a77b6f31f35763c95b",
    paths: [".github/workflows/ci.yml", ".github/workflows/publish.yml", "package.json"],
    review:
      "Consider repeated builds or checks, but preserve OS and coverage differences, required ci-ok and every privileged release or publishing effect."
  },
  {
    repo: "github/gitignore",
    sha: "2dd7806f98e9d52e8568c52afe126c0721f38dcf",
    paths: [".github/workflows/gitignore-formatting.yml"],
    review:
      "One narrow formatting job installs tools, rewrites files and inspects git diff. Question the payoff of replaying it and protect the diff signal."
  },
  {
    repo: "sindresorhus/awesome",
    sha: "bc98e517ddca672f55f9857d714fc3ea3c3540b2",
    paths: [".github/workflows/main.yml", ".github/workflows/repo_linter.sh"],
    review:
      "The path-filtered lint depends on a PR diff and live state of another repo. A stale result or running arbitrary new repos is a poor trade. A reasoned no is valuable."
  },
  {
    repo: "openai/openai-node",
    sha: "300a1e9c60b47821d116b0fb6bd2ef44cad6aea1",
    paths: [
      ".github/workflows/detect-breaking-changes.yml",
      "scripts/detect-breaking-changes",
      "scripts/bootstrap",
      "scripts/prepare-compatibility-tests.mts",
      "scripts/lint",
      "package.json"
    ],
    review:
      "The API check depends on both head and the exact base revision, including tests removed from head. Never reuse a head-only verdict or assume event context on replay."
  },
  {
    repo: "fastify/fastify",
    sha: "af612e69ae7fcd8bdc797e53922dc11f9066e663",
    paths: [".github/workflows/ci.yml", "package.json"],
    review:
      "Unit and type checks repeat under different Node, OS and pino versions. Distinguish npm download caching from check results. Never collapse compatibility coverage."
  },
  {
    repo: "prettier/prettier",
    sha: "505faaa05e184559a406a2adc8597c838d64c2d1",
    paths: [".github/workflows/dev-test.yml", ".github/workflows/_build.yml", "package.json"],
    review:
      "Jest, coverage and a live timing probe have different semantics. Limit reuse to appropriate checks, preserving fresh latency data and platform coverage."
  },
  {
    repo: "sindresorhus/is",
    sha: "e9c026c611c1160eaad50da00be4e676b626018f",
    paths: [".github/workflows/main.yml", "package.json"],
    review:
      "A single npm test bundles two TypeScript checks, lint and a runtime test on two Nodes. Weigh overhead against actual repeated work on this small workflow."
  }
]
