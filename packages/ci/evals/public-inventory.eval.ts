import { expect, it } from "vitest"
import { ci, keepingPrograms, keptOnRunner, withStaticExclusions } from "../src/contract/Inventory.vibe"
import { readWorkflow } from "../src/inventory/GithubActions.vibe"

// The only network reads are these explicit pins. Workflow contents are data.
// Never clone a project, follow a path supplied by a workflow or run its commands.
// These are individual workflow samples, not claims that a repository replays.
const samples = [{
  "repo": "angular/angular",
  "sha": "b7583d84352fbbd858704aefcb9d3413a5365572",
  "workflow": "ci.yml",
  "files": [".github/actions/deploy-docs-site/action.yml"],
  "total": 9,
  "minimum": [],
  "credentialed": ["ci.yml:adev-deploy"]
}, {
  "repo": "vuejs/core",
  "sha": "ede97e29f65bf635c08136a35b2b36d0eb6eb23e",
  "workflow": "ci.yml",
  "files": [".github/workflows/test.yml", ".node-version"],
  "total": 6,
  "minimum": [],
  "credentialed": []
}, {
  "repo": "honojs/hono",
  "sha": "aa9467bcdbb4fc82e2b94c12d6d7cf2692c432d6",
  "workflow": "ci.yml",
  "files": [".github/actions/perf-measures/action.yml", ".tool-versions"],
  "total": 10,
  "minimum": ["ci.yml:deno", "ci.yml:node"],
  "credentialed": ["ci.yml:main"]
}, {
  "repo": "sveltejs/kit",
  "sha": "c0ad69bea1624e8bc9fa0d248b371e432f914951",
  "workflow": "ci.yml",
  "files": [".github/actions/node-setup/action.yml", ".github/actions/playwright-setup/action.yml"],
  "total": 3,
  "minimum": ["ci.yml:lint-all", "ci.yml:test", "ci.yml:e2e"],
  "credentialed": []
}, {
  "repo": "sindresorhus/ky",
  "sha": "1feef4d0774c3704a5bf1e36f3c9f4e10367b72a",
  "workflow": "main.yml",
  "files": [],
  "total": 2,
  "minimum": ["main.yml:test", "main.yml:browser"],
  "credentialed": []
}, {
  "repo": "openai/openai-node",
  "sha": "159ca715ab0c98d8fac1bbac77795b061991145f",
  "workflow": "ci.yml",
  "files": [".nvmrc"],
  "total": 10,
  "minimum": [],
  "credentialed": ["ci.yml:examples"]
}, {
  "repo": "microsoft/playwright",
  "sha": "0b205ff363fc13439360e0d8bc1a7d4d65229eaa",
  "workflow": "pr-tests-primary.yml",
  "files": [
    ".github/actions/run-test/action.yml",
    ".github/actions/ci-env/action.yml",
    ".github/actions/upload-blob-report/action.yml",
    ".github/actions/upload-parquet-report/action.yml"
  ],
  "total": 7,
  "minimum": [
    "pr-tests-primary.yml:test_linux",
    "pr-tests-primary.yml:test_test_runner",
    "pr-tests-primary.yml:test_test_runner_bun",
    "pr-tests-primary.yml:test_test_runner_mac",
    "pr-tests-primary.yml:test_web_components",
    "pr-tests-primary.yml:test_vscode_extension",
    "pr-tests-primary.yml:test_package_installations"
  ],
  "credentialed": []
}, {
  "repo": "solidjs/solid",
  "sha": "447c46b4ea82cde64f3a8b9aed60d04718ec467c",
  "workflow": "main-ci.yml",
  "files": [".nvmrc"],
  "total": 3,
  "minimum": ["main-ci.yml:job", "main-ci.yml:babel-8", "main-ci.yml:lowered-show"],
  "credentialed": []
}, {
  "repo": "tailwindlabs/tailwindcss",
  "sha": "4a74dde2ee972de7f58548ac6f8b626ffc19f002",
  "workflow": "ci.yml",
  "files": [],
  "total": 3,
  "minimum": ["ci.yml:changelog"],
  "credentialed": []
}, {
  "repo": "trpc/trpc",
  "sha": "761c3d95bbfa08d5e1dd70ff28ec7316d048ca75",
  "workflow": "main.yml",
  "files": [".github/setup/action.yml", ".nvmrc"],
  "total": 7,
  "minimum": [
    "main.yml:build",
    "main.yml:typecheck",
    "main.yml:verify-packed",
    "main.yml:typecheck-www",
    "main.yml:monotest-build"
  ],
  "credentialed": ["main.yml:e2e"]
}, {
  "repo": "shadcn-ui/ui",
  "sha": "b19754fa65a9b47d361d1c4c3d4167505fdaf41c",
  "workflow": "test.yml",
  "files": [],
  "total": 3,
  "minimum": ["test.yml:test", "test.yml:react", "test.yml:helpers"],
  "credentialed": []
}, {
  "repo": "colinhacks/zod",
  "sha": "e3309646b9165cffa3e0af305d9c01f6167bc2da",
  "workflow": "test.yml",
  "files": [".nvmrc"],
  "total": 3,
  "minimum": ["test.yml:test-node", "test.yml:lint", "test.yml:check-circular"],
  "credentialed": []
}]

const pinnedText = async (repo: string, sha: string, path: string) => {
  const response = await fetch(`https://raw.githubusercontent.com/${repo}/${sha}/${path}`, {
    redirect: "error",
    signal: AbortSignal.timeout(15_000)
  })
  if (!response.ok) throw new Error(`${repo}@${sha} ${path} returned ${response.status}`)
  return response.text()
}

// Existing eligible jobs must stay visible. Newly supported jobs are welcome.
// Fetch time is outside the budget. The CLI startup budget is in inventory.eval.ts.
it.runIf(process.env["SMITHERS_CI_PUBLIC_EVAL"] === "1").each(samples)(
  "$repo inventory accounts for every job and explains credential blockers",
  async ({ repo, sha, workflow, files, total, minimum, credentialed }) => {
    const file = ".github/workflows/" + workflow
    const contents = new Map(
      await Promise.all(
        [file, "package.json", ...files].map(async (path) => [path, await pinnedText(repo, sha, path)] as const)
      )
    )
    const start = performance.now()
    const parsed = readWorkflow(file, contents.get(file)!, {
      repository: repo,
      defaultBranch: "main",
      read: (path) => contents.get(path)
    })
    const source = withStaticExclusions({ version: 1, repository: repo, commit: sha, ...parsed })
    const kept = ci(keepingPrograms(source, keptOnRunner)).jobs.map((job) => job.id)
    const excluded = source.staticExclusions ?? []
    const elapsed = performance.now() - start
    expect(elapsed, "Static workflow analysis in milliseconds").toBeLessThan(1_000)
    expect(parsed.jobs).toHaveLength(total)
    expect(kept).toEqual(expect.arrayContaining(minimum))
    expect([...kept, ...excluded.map((entry) => entry.job)].sort()).toEqual(parsed.jobs.map((job) => job.id).sort())
    for (const id of credentialed) {
      expect(excluded.find((entry) => entry.job === id)?.reasons.map((reason) => reason.feature)).toContain("secret")
    }
    console.log(
      JSON.stringify({ repo, sha, workflow, kept, excluded: excluded.length, analysisMs: Math.round(elapsed) })
    )
  },
  25_000
)
