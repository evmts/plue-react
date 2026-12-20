import { describe, expect, it } from "vitest"
import { ci, type Job, notReplayed } from "../../src/contract/Inventory.vibe"
import { assemble } from "../../src/inventory/Draft.vibe"
import { readWorkflow } from "../../src/inventory/GithubActions.vibe"
import { neededTools, onMachine } from "../../src/inventory/Tools.ts"
import { oneVariant } from "../../src/replay/Asked.vibe"

const file = ".github/workflows/ci.yml"
const read = (text: string) => readWorkflow(file, text)

const jobOf = (text: string, id = "ci.yml:test"): Job => {
  const job = read(text).jobs.find((candidate) => candidate.id === id)
  if (job === undefined) throw new Error(`no job ${id}`)
  return job
}

/** A workflow with one job `test` holding these steps, written as YAML list items. */
const withSteps = (steps: string, jobExtra = "") => `
on: push
jobs:
  test:
    runs-on: ubuntu-latest
${jobExtra}
    steps:
${steps}
`

const features = (job: Job) => job.unsupported.map((entry) => entry.feature)
const details = (job: Job) => job.unsupported.map((entry) => entry.detail)

describe("readWorkflow jobs", () => {
  it("rejects an end-of-options marker before the shell script", () => {
    expect(features(jobOf(withSteps("      - run: echo ok\n        shell: bash -- {0}")))).toContain("shell")
  })

  it("reads a job's steps, needs, triggers, runner and names", () => {
    const { jobs } = read(`
name: CI
on: [push, pull_request]
jobs:
  build:
    name: Build it
    runs-on: ubuntu-latest
    steps:
      - name: Install
        run: bun install --frozen-lockfile
      - run: |
          bun run build
          bun run check
  test:
    needs: build
    runs-on: [self-hosted, linux]
    steps:
      - run: bun test
  all:
    needs: [build, test]
    runs-on: ubuntu-latest
    steps: []
`)
    expect(jobs.map((job) => job.id)).toEqual(["ci.yml:build", "ci.yml:test", "ci.yml:all"])
    expect(jobs[0]).toEqual({
      id: "ci.yml:build",
      source: "github-actions",
      file,
      name: "Build it",
      needs: [],
      triggers: ["push", "pull_request"],
      matrix: [],
      runsOn: "ubuntu-latest",
      steps: [
        {
          id: "ci.yml:build:1",
          name: "Install",
          command: "bun install --frozen-lockfile",
          cwd: "",
          env: {},
          secrets: [],
          runner: expect.any(String)
        },
        {
          id: "ci.yml:build:2",
          command: "bun run build\nbun run check",
          cwd: "",
          env: {},
          secrets: [],
          runner: expect.any(String)
        }
      ],
      unsupported: []
    })
    expect(jobs[1]?.needs).toEqual(["ci.yml:build"])
    expect(jobs[1]?.runsOn).toBe("self-hosted,linux")
    expect(jobs[2]?.needs).toEqual(["ci.yml:build", "ci.yml:test"])
  })

  it("reads each form of trigger and reports event filters", () => {
    expect(jobOf("on: push\njobs: { test: { steps: [] } }").triggers).toEqual(["push"])
    expect(jobOf("jobs: { test: { steps: [] } }").triggers).toEqual([])
    const filtered = jobOf(`
on:
  workflow_dispatch:
  schedule:
    - cron: "0 0 * * *"
  push:
    branches: [main]
    paths-ignore: [docs/**]
  pull_request:
    types: [opened]
jobs: { test: { steps: [] } }
`)
    expect(filtered.triggers).toEqual(["workflow_dispatch", "schedule", "push", "pull_request"])
    expect(filtered.unsupported).toEqual([
      { feature: "trigger-filter", detail: `${file}: push runs only for matching branches, paths-ignore` },
      { feature: "trigger-filter", detail: `${file}: pull_request runs only for matching types` }
    ])
  })

  it("reports a workflow that only a pushed tag starts as a release, not as a filter", () => {
    const featuresFor = (on: string): ReadonlyArray<string> =>
      features(jobOf(`on:\n${on}\njobs: { test: { steps: [] } }`))
    const release = jobOf(`
on:
  workflow_dispatch:
  push:
    tags: ["v*"]
jobs: { test: { steps: [] } }
`)
    expect(release.unsupported).toEqual([
      { feature: "trigger-filter", detail: `${file}: push runs only for matching tags` },
      { feature: "release-trigger", detail: `${file}: push runs only for tags` }
    ])
    // A push that also names branches, or a workflow a pull request also starts, runs for a change.
    expect(featuresFor("  push: { branches: [main], tags: ['v*'] }")).toEqual(["trigger-filter"])
    expect(featuresFor("  push: { branches-ignore: [wip], tags: ['v*'] }")).toEqual(["trigger-filter"])
    expect(featuresFor("  push: { tags: ['v*'] }\n  pull_request:")).toEqual(["trigger-filter"])
    expect(featuresFor("  push: { tags: ['v*'] }\n  merge_group:")).toEqual(["trigger-filter"])
    expect(featuresFor("  push: { tags-ignore: ['v*'] }")).toEqual(["trigger-filter", "release-trigger"])
    expect(featuresFor("  push: { paths: [src/**] }")).toEqual(["trigger-filter"])
    expect(featuresFor("  push:")).toEqual([])
  })

  it("reports a job its workflow or its own permissions let write", () => {
    const written = (permissions: string, own = ""): ReadonlyArray<string> =>
      jobOf(`on: push\n${permissions}\njobs: { test: { ${own}steps: [] } }`).unsupported
        .filter((entry) => entry.feature === "write-permission").map((entry) => entry.detail)
    expect(written("permissions: { contents: write, id-token: write, issues: read }")).toEqual([
      `${file}: test may write contents, id-token`
    ])
    expect(written("permissions: write-all")).toEqual([`${file}: test may write every scope`])
    expect(written("permissions: read-all")).toEqual([])
    expect(written("permissions: { contents: read }")).toEqual([])
    expect(written("")).toEqual([])
    // A job's own permissions replace its workflow's.
    expect(written("permissions: { contents: write }", "permissions: { contents: read }, ")).toEqual([])
    expect(written("permissions: { contents: read }", "permissions: { packages: write }, ")).toEqual([
      `${file}: test may write packages`
    ])
    expect(written("permissions: { contents: write }", "permissions: {}, ")).toEqual([])
  })

  it("reports what a job needs that a command cannot reproduce", () => {
    const job = jobOf(`
on: push
jobs:
  test:
    if: github.ref == 'refs/heads/main'
    services: { db: { image: postgres } }
    container: node:22
    environment: production
    continue-on-error: true
    runs-on: { group: large }
    needs: { bad: true }
    steps: []
`)
    expect(features(job).sort()).toEqual([
      "condition",
      "container",
      "continue-on-error",
      "environment",
      "malformed-job",
      "runner",
      "services"
    ])
    expect(job.runsOn).toBeUndefined()
    expect(job.needs).toEqual([])
    // Without the default branch nobody can say what `github.ref` is, so the job stays out.
    expect(details(job)).toContain(
      `${file}: test runs only if github.ref == 'refs/heads/main': the default branch is not known here`
    )
  })

  it("reports a reusable workflow, a job with no steps and a job that is not a mapping", () => {
    const { jobs } = read(`
on: push
jobs:
  shared:
    uses: ./.github/workflows/other.yml
  empty:
    runs-on: ubuntu-latest
  odd: nonsense
`)
    expect(jobs[0]?.unsupported[0]).toEqual({
      feature: "uses",
      detail: `${file}: ./.github/workflows/other.yml is a reusable workflow; its jobs were not read`
    })
    expect(jobs[0]?.runsOn).toBeUndefined()
    expect(features(jobs[1] as Job)).toEqual(["malformed-job"])
    expect(jobs[2]).toMatchObject({ id: "ci.yml:odd", name: "odd", triggers: ["push"], steps: [] })
    expect(features(jobs[2] as Job)).toEqual(["malformed-job"])
  })

  it("reports a runner chosen by an expression, keeping a matrix runner as written", () => {
    const computed = jobOf(`
on: push
jobs:
  test:
    runs-on: \${{ fromJSON(vars.RUNNERS) }}
    steps: []
`)
    expect(computed.runsOn).toBe("${{ fromJSON(vars.RUNNERS) }}")
    expect(features(computed)).toEqual(["runner"])
    const matrix = jobOf(`
on: push
jobs:
  test:
    runs-on: \${{ matrix.os }}
    strategy: { matrix: { os: [ubuntu-latest, macos-latest] } }
    steps: []
`)
    expect(matrix.runsOn).toBe("${{ matrix.os }}")
    expect(matrix.unsupported).toEqual([])
    expect(matrix.matrix).toEqual([{ os: "ubuntu-latest" }, { os: "macos-latest" }])
  })
})

describe("readWorkflow steps", () => {
  it("records a uses step as unsupported and adds no command", () => {
    const job = jobOf(withSteps(`
      - uses: actions/checkout@v4
      - run: bun test
      - uses: dorny/test-reporter@v2
        with: { name: tests, path: report.xml, reporter: java-junit }
`))
    expect(job.steps.map((step) => [step.id, step.command])).toEqual([["ci.yml:test:1", "bun test"]])
    expect(job.unsupported).toEqual([
      { feature: "host-action", detail: `${file}: actions/checkout@v4 has no command to run` },
      { feature: "uses", detail: `${file}: dorny/test-reporter@v2 has no command to run` }
    ])
  })

  it("reports steps it cannot read", () => {
    const job = jobOf(withSteps(`
      - just text
      - name: Nothing
      - run: [not, text]
      - run: "   "
`))
    expect(features(job)).toEqual(["malformed-step", "malformed-step", "malformed-step", "empty-command"])
    expect(job.steps).toEqual([])
    expect(details(job)[1]).toBe(`${file}: test step 2 (Nothing) has neither run nor uses`)
  })

  it("reports a step allowed to fail, and keeps the command", () => {
    const job = jobOf(withSteps(`
      - run: bun test
        if: always()
        continue-on-error: true
      - run: bun lint
        continue-on-error: false
      - run: bun fmt
        continue-on-error: \${{ runner.environment == 'github-hosted' }}
`))
    expect(job.steps).toHaveLength(3)
    expect(job.unsupported).toEqual([
      { feature: "continue-on-error", detail: `${file}: test step 1 may fail without failing the job` }
    ])
  })

  it("merges env from workflow, job and step, the nearest winning", () => {
    const { jobs } = read(`
on: push
env: { LEVEL: workflow, ONLY_WORKFLOW: "1", COUNT: 3, FLAG: true, EMPTY: null }
jobs:
  test:
    runs-on: ubuntu-latest
    env: { LEVEL: job }
    steps:
      - run: echo a
        env: { LEVEL: step, FROM_ENV: "\${{ env.ONLY_WORKFLOW }}-x" }
      - run: echo \${{ env.LEVEL }}
`)
    const [first, second] = jobs[0]?.steps ?? []
    expect(first?.env).toEqual({
      LEVEL: "step",
      ONLY_WORKFLOW: "1",
      COUNT: "3",
      FLAG: "true",
      EMPTY: "",
      FROM_ENV: "1-x"
    })
    // A step after the first reads a variable of the job when it runs: any step before it may have set it anew.
    expect(second?.command).toBe("echo \${{ env.LEVEL }}")
    expect(second?.env).toMatchObject({ LEVEL: "job" })
  })

  it("reports env it cannot read and leaves those variables out", () => {
    const job = jobOf(withSteps(`
      - run: echo \${{ env.TITLE }}
        env:
          TITLE: \${{ github.retention_days }}
          LIST: [a]
      - run: echo ok
        env: \${{ fromJSON(vars.ENV) }}
`))
    expect(job.steps.map((step) => step.command)).toEqual(["echo ok"])
    expect(job.steps.map((step) => step.env)).toEqual([{}])
    const unread = "github.retention_days: github.retention_days is known only on GitHub"
    expect(job.unsupported).toEqual([
      { feature: "expression", detail: `${file}: test step 1 sets TITLE from ${unread}` },
      { feature: "malformed-env", detail: `${file}: test step 1 sets LIST to a list or mapping` },
      // A variable nobody could read is not read as empty: the step that reads it is refused.
      { feature: "expression", detail: `${file}: test step 1 depends on env.TITLE: ${unread}` },
      { feature: "expression", detail: `${file}: test step 2 computes its whole environment` }
    ])
  })

  it("keeps matrix variables as written and resolves nothing else it cannot know", () => {
    const job = jobOf(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        shard: [1, 2]
        node: [{ version: 20 }]
    steps:
      - run: bun test --shard=\${{matrix.shard}}/2 --node=\${{ matrix.node.version }}
        env: { SHARD: "\${{ matrix.shard }}" }
        working-directory: packages/\${{ matrix.shard }}
      - run: echo \${{ matrix.missing }}
      - run: echo \${{ github.sha }} \${{ inputs.name }}
`)
    expect(job.matrix).toEqual([
      { shard: "1", "node.version": "20" },
      { shard: "2", "node.version": "20" }
    ])
    expect(job.steps[0]).toMatchObject({
      command: "bun test --shard=${{ matrix.shard }}/2 --node=${{ matrix.node.version }}",
      cwd: "packages/${{ matrix.shard }}",
      env: { SHARD: "${{ matrix.shard }}" }
    })
    // GitHub reads a matrix key no variant has, and an input a push does not give, as empty. The commit is
    // filled in when the step runs.
    expect(job.steps.slice(1).map((step) => step.command)).toEqual(["echo", "echo ${{ github.sha }}"])
    expect(job.unsupported).toEqual([])
  })

  it("reports a matrix it cannot read", () => {
    const job = jobOf(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    strategy: { matrix: "\${{ fromJSON(needs.a.outputs.m) }}" }
    steps:
      - run: echo \${{ matrix.x }}
`)
    expect(job.matrix).toEqual([])
    expect(job.steps).toEqual([])
    expect(features(job)).toEqual(["matrix", "expression"])
  })

  it("records secrets by name only", () => {
    const job = jobOf(`
on: push
env: { WORKFLOW_TOKEN: "\${{ secrets.WORKFLOW_TOKEN }}" }
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: bun publish
        env:
          NPM_TOKEN: \${{ secrets.NPM_TOKEN }}
          GH_TOKEN: \${{ github.token }}
          MIXED: prefix-\${{ secrets.OTHER }}
      - run: curl -H "\${{ secrets.INLINE }}" example.test
`)
    expect(job.steps).toHaveLength(1)
    expect(job.steps[0]?.secrets).toEqual(["OTHER", "WORKFLOW_TOKEN", "NPM_TOKEN", "GITHUB_TOKEN"])
    expect(job.steps[0]?.secretEnv).toEqual({
      WORKFLOW_TOKEN: "WORKFLOW_TOKEN",
      NPM_TOKEN: "NPM_TOKEN",
      GH_TOKEN: "GITHUB_TOKEN"
    })
    expect(job.steps[0]?.env).toEqual({})
    expect(details(job)).toEqual([
      `${file}: test step 1 builds MIXED from secret OTHER`,
      `${file}: test step 2 depends on secret INLINE`
    ])
  })

  it("keeps literal credentials out of steps", () => {
    const value = `ghp_${"a".repeat(30)}`
    const job = jobOf(withSteps(`
      - run: curl -u ${value} example.test
      - run: echo ok
        env: { API_KEY: plain-text, LOOKS_FINE: ${value}, READ_LATER: "$OTHER_TOKEN", API_TOKEN: "$ecret1" }
`))
    expect(job.steps.map((step) => step.command)).toEqual(["echo ok"])
    expect(job.steps[0]?.secrets).toEqual(["API_KEY", "LOOKS_FINE", "API_TOKEN"])
    expect(job.steps[0]?.env).toEqual({ READ_LATER: "$OTHER_TOKEN" })
    expect(JSON.stringify(job)).not.toContain("$ecret1")
    expect(JSON.stringify(job)).not.toContain(value)
    expect(JSON.stringify(job)).not.toContain("plain-text")
  })

  it("withholds a URL whose path is long enough to be the credential, as a webhook's is", () => {
    // Review finding 6: this value was printed by `inventory --json` and written into the generated PACKAGE.ts.
    const webhook = "https://hooks.example.com/services/T000/B000/PLANTED-value-13"
    const job = jobOf(withSteps(`
      - run: echo ok
        env:
          webhook: ${webhook}
          DOCS: https://example.com/docs/ci
          HOME_PAGE: https://example.com
          EXACT: https://example.com/1234567890123456789
          SHORT: https://example.com/123456789012345678
          WITH_QUERY: https://example.com/short?ref=${"x".repeat(40)}
          NOT_A_URL: packages/app/src/generated/schema/index.ts
`))
    expect(job.steps[0]?.env).toEqual({
      DOCS: "https://example.com/docs/ci",
      HOME_PAGE: "https://example.com",
      // 19 characters after the slash make a path of 20; 18 do not.
      SHORT: "https://example.com/123456789012345678",
      WITH_QUERY: `https://example.com/short?ref=${"x".repeat(40)}`,
      NOT_A_URL: "packages/app/src/generated/schema/index.ts"
    })
    expect(job.steps[0]?.secretEnv).toEqual({ webhook: "webhook", EXACT: "EXACT" })
    expect(job.steps[0]?.secrets).toEqual(["webhook", "EXACT"])
    expect(JSON.stringify(job)).not.toContain("PLANTED")
    expect(features(job)).toContain("secret-value")
  })

  it("reads working directories", () => {
    const job = jobOf(`
on: push
defaults: { run: { working-directory: from-workflow } }
env: { DIR: packages/a }
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: a
      - run: b
        working-directory: ./packages//x/../y/
      - run: c
        working-directory: \${{ env.DIR }}
      - run: d
        working-directory: \${{ github.workspace }}/tools
      - run: e
        working-directory: .
      - run: f
        working-directory: /tmp
      - run: g
        working-directory: ../outside
      - run: h
        working-directory: \${{ steps.root.outputs.dir }}
      - run: i
        working-directory: \${{ secrets.DIR }}
      - id: made
        run: j
      - run: k
        working-directory: \${{ steps.made.outputs.dir }}
      - run: l
        working-directory: \${{ github.retention_days }}/x
      - run: m
        working-directory: \${{ github.workspace }}
`)
    expect(job.steps.map((step) => [step.command, step.cwd])).toEqual([
      ["a", "from-workflow"],
      ["b", "packages/y"],
      // Steps ran before these two, so a directory from a variable or a step's output is entered when the step runs.
      ["c", ""],
      ["d", "tools"],
      ["e", ""],
      // No step is named `root`, so GitHub reads its output as empty: the repository root.
      ["h", ""],
      ["j", "from-workflow"],
      ["k", ""],
      ["m", ""]
    ])
    expect(job.steps[2]?.runner).toContain(`__ci_enter "$__v`)
    expect(details(job)).toEqual([
      `${file}: test step 3: its working directory is decided while the job runs`,
      `${file}: test step 6: its directory /tmp is outside the repository`,
      `${file}: test step 7: its directory ../outside is outside the repository`,
      `${file}: test step 9: its directory comes from secret DIR`,
      `${file}: test step 11: its working directory is decided while the job runs`,
      `${file}: test step 12: its directory comes from github.retention_days: github.retention_days is known only on GitHub`
    ])
  })

  it("lets job defaults override workflow defaults", () => {
    const job = jobOf(`
on: push
defaults: { run: { working-directory: workflow, shell: sh } }
jobs:
  test:
    runs-on: ubuntu-latest
    defaults: { run: { working-directory: job } }
    steps:
      - run: a
`)
    expect(job.steps[0]).toMatchObject({ cwd: "job", command: "a" })
    expect(job.steps[0]?.runner).toContain(`"$__script" 'sh' '-e'`)
    const shellOnly = jobOf(`
on: push
defaults: { run: { working-directory: workflow } }
jobs:
  test:
    runs-on: ubuntu-latest
    defaults: { run: { shell: sh } }
    steps:
      - run: a
`)
    expect(shellOnly.steps[0]).toMatchObject({ cwd: "workflow", command: "a" })
    expect(shellOnly.steps[0]?.runner).toContain(`"$__script" 'sh' '-e'`)
  })

  // "Workflow syntax: jobs.<job_id>.steps[*].shell": `bash` is `bash --noprofile --norc -eo pipefail {0}`, and a
  // step that names no shell runs under `bash -e {0}`.
  it("runs a step under the shell it names", () => {
    const job = jobOf(withSteps(`
      - run: echo "it's"
        shell: bash
      - run: echo two
        shell: bash -e {0}
      - run: print("no")
        shell: python
      - run: echo three
        shell: 7
      - run: echo four
`))
    expect(job.steps.map((step) => step.command)).toEqual([`echo "it's"`, "echo two", "echo four"])
    expect(job.steps.map((step) => step.runner?.split("\n").at(-2))).toEqual([
      `__ci_run '-1' "$__script" 'bash' '--noprofile' '--norc' '-eo' 'pipefail'`,
      `__ci_run '-2' "$__script" 'bash' '-e'`,
      `__ci_run '-5' "$__script" 'bash' '-e'`
    ])
    expect(details(job)).toEqual([
      `${file}: test step 3 runs in python`,
      `${file}: test step 4 names its shell with a value that is not text`
    ])
  })

  it("uses a single shell across the non-Windows variants of a platform matrix", () => {
    const platform = (rows: string) =>
      jobOf(`
on: push
jobs:
  test:
    runs-on: \${{ matrix.platform.os }}
    defaults:
      run:
        shell: \${{ matrix.platform.shell }}
    strategy:
      matrix:
        platform: [${rows}]
    steps:
      - run: npm test
`)
    const linux = "{os: ubuntu-latest, shell: bash}"
    const mac = "{os: macos-latest, shell: bash}"
    const windows = "{os: windows-latest, shell: powershell}"
    const job = platform([linux, mac, windows].join(", "))
    expect(job.unsupported).toEqual([])
    expect(job.matrix).toHaveLength(3)
    expect(job.steps[0]?.runner).toContain("pipefail")
    expect(platform("{os: ubuntu-latest, shell: sh}").steps).toHaveLength(1)
    for (
      const rows of [
        windows,
        linux + ", {os: macos-latest, shell: sh}",
        linux + ", {os: macos-latest}",
        linux + ", {os: ubuntu-latest, shell: pwsh}"
      ]
    ) {
      expect(platform(rows).unsupported.some((entry) => entry.feature === "shell")).toBe(true)
    }
  })

  it("does not read PowerShell steps as shell commands", () => {
    const only = jobOf(`
on: push
jobs:
  test:
    runs-on: windows-latest
    steps:
      - run: Get-ChildItem
      - run: ls
        shell: bash
`)
    expect(only.steps).toHaveLength(1)
    expect(details(only)).toEqual([`${file}: test step 1 runs in PowerShell on Windows`])
    const some = jobOf(`
on: push
jobs:
  test:
    runs-on: \${{ matrix.os }}
    strategy: { matrix: { os: [ubuntu-latest, windows-latest] } }
    steps:
      - run: ls
`)
    // The Windows variant is left out where the job is replayed, so the job keeps its command and has no blocker.
    expect(some.steps).toHaveLength(1)
    expect(some.unsupported).toEqual([])
    expect(some.matrix).toEqual([{ os: "ubuntu-latest" }, { os: "windows-latest" }])
    const partial = jobOf(`
on: push
jobs:
  test:
    runs-on: \${{ matrix.os }}
    strategy: { matrix: { include: [{ os: ubuntu-latest }, { extra: a }] } }
    steps:
      - run: ls
`)
    expect(partial.unsupported).toEqual([])
  })

  it("reports a command that reads a runner variable a replay cannot give", () => {
    const job = jobOf(withSteps(`
      - run: echo x >> "$GITHUB_OUTPUT"; echo "$RUNNER_TEMP $GITHUB_WORKSPACE $GITHUB_SHA $CI"
      - run: gh api "repos/$GITHUB_REPOSITORY" --jq "$GITHUB_TOKEN$GITHUB_REF_PROTECTED"
      - run: echo "$GITHUB_REF"
        env: { GITHUB_REF: mine }
`))
    // The repository's name is not known in this test, and no runner says whether a ref is protected.
    expect(job.steps.map((step) => step.id)).toEqual(["ci.yml:test:1", "ci.yml:test:2"])
    expect(job.unsupported).toEqual([
      {
        feature: "runner-variable",
        detail: `${file}: test step 2 reads GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_REF_PROTECTED`
      }
    ])
  })
})

describe("readWorkflow exactness", () => {
  it("never pastes a literal secret into a command or another variable", () => {
    const job = jobOf(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    env: { API_KEY: hunter2 }
    steps:
      - run: curl -u \${{ env.API_KEY }} x.test
      - run: echo ok
        env: { COPY: "\${{ env.API_KEY }}" }
`)
    expect(job.steps.map((step) => step.command)).toEqual(["echo ok"])
    expect(job.steps[0]?.env).toEqual({})
    expect(job.steps[0]?.secretEnv).toEqual({ COPY: "API_KEY", API_KEY: "API_KEY" })
    expect(details(job)[0]).toBe(`${file}: test step 1 depends on secret API_KEY`)
    expect(JSON.stringify(job)).not.toContain("hunter2")
  })

  it("treats a dollar sign in a secret-named value as part of the value", () => {
    const job = jobOf(withSteps(`
      - run: go
        env: { API_TOKEN: "pa$$word1" }
`))
    expect(job.steps[0]).toMatchObject({ env: {}, secretEnv: { API_TOKEN: "API_TOKEN" } })
  })

  it("forgets a secret when a nearer env block sets the same variable", () => {
    const job = jobOf(`
on: push
env: { DEPLOY: "\${{ secrets.DEPLOY }}" }
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: go
        env: { DEPLOY: "off" }
`)
    expect(job.steps[0]).toMatchObject({ env: { DEPLOY: "off" }, secrets: [] })
    expect(job.steps[0]?.secretEnv).toBeUndefined()
  })

  it("gives the workflow's and a job's env no env context, as GitHub does", () => {
    const job = jobOf(`
on: push
env: { A: x, B: "\${{ env.A }}" }
jobs:
  test:
    runs-on: ubuntu-latest
    env: { C: "\${{ env.A }}" }
    steps:
      - run: go
`)
    expect(job.steps[0]?.env).toEqual({ A: "x" })
    expect(details(job).sort()).toEqual([
      `${file}: test sets C from env.A: env is not a context an expression can read`,
      `${file}: the workflow sets B from env.A: env is not a context an expression can read`
    ])
  })

  it("makes a matrix key a variant lacks empty, as GitHub reads it", () => {
    const job = jobOf(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    strategy: { matrix: { n: [1, 2], include: [{ n: 1, extra: yes1 }, { n: 1, unused: z }] } }
    steps:
      - run: t --flag=\${{ matrix.extra }}
`)
    expect(job.matrix).toEqual([{ n: "1", extra: "yes1", unused: "z" }, { n: "2", extra: "" }])
  })

  it.each([
    ["windows-\${{ matrix.v }}", "{ v: [2022, 2025] }"],
    ["\${{ matrix.os }}", "{ os: [windows-2022, windows-2025] }"],
    ["\${{ matrix.pool }}-\${{ matrix.os }}", "{ pool: [a], os: [windows] }"]
  ])("reads %s with every variant on Windows as PowerShell", (runsOn, matrix) => {
    const job = jobOf(`
on: push
jobs:
  test:
    runs-on: ${runsOn}
    strategy: { matrix: ${matrix} }
    steps:
      - run: dir
`)
    expect(job.steps).toEqual([])
    expect(features(job)).toEqual(["shell"])
  })

  it.each([
    ["the job", "    env: { API_KEY: \"\${{ matrix.k }}\" }\n    steps:\n      - run: go"],
    ["a step", "    steps:\n      - run: go\n        env: { API_KEY: \"\${{ matrix.k }}\" }"]
  ])("keeps a matrix value out of the inventory when %s gives it to a secret-named variable", (_where, rest) => {
    const job = jobOf(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    strategy: { matrix: { k: [hunter2] } }
${rest}
`)
    expect(job.matrix).toEqual([])
    expect(features(job)).toContain("matrix")
    expect(JSON.stringify(job)).not.toContain("hunter2")
  })

  it("refuses a matrix value that would end the quoting around a script", () => {
    const job = jobOf(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    strategy: { matrix: { a: ["--grep 'x y'"] } }
    steps:
      - run: t \${{ matrix.a }}
        shell: bash
      - run: t \${{ matrix.a }}
`)
    expect(details(job)).toEqual([`${file}: test puts a matrix value holding a quote into a script`])
  })

  it("reads a numeric directory and reports one that is not a scalar", () => {
    const job = jobOf(withSteps(`
      - run: a
        working-directory: 2024
      - run: b
        working-directory: [x]
`))
    expect(job.steps.map((step) => step.cwd)).toEqual(["2024"])
    expect(details(job)).toEqual([`${file}: test step 2 has a directory that is not text`])
  })

  it("checks a matrix directory against every variant", () => {
    const inside = jobOf(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    strategy: { matrix: { d: [a/b] } }
    steps:
      - run: a
        working-directory: ./\${{ matrix.d }}/../
`)
    expect(inside.steps[0]?.cwd).toBe("\${{ matrix.d }}/..")
    const outside = jobOf(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    strategy: { matrix: { d: [a, /opt/x] } }
    steps:
      - run: a
        working-directory: \${{ matrix.d }}
`)
    expect(outside.steps).toEqual([])
    expect(features(outside)).toEqual(["working-directory"])
  })

  it("reports a strategy computed when the workflow runs", () => {
    const job = jobOf(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    strategy: \${{ fromJSON(vars.S) }}
    steps: []
`)
    expect(features(job)).toEqual(["matrix"])
  })
})

describe("readWorkflow toolchains", () => {
  it("keeps the independent Deno check while excluding jobs that need credentials or write access", () => {
    const inventory = assemble("r", "c", [read(`
on: [push, pull_request]
jobs:
  deno:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with: { path: ./ }
      - uses: denoland/setup-deno@22d081ff2d3a40755e97629de92e3bcbfa7cf2ed
        with: { deno-version: v1.x }
      - run: deno test
  browser:
    runs-on: ubuntu-latest
    container:
      image: ghcr.io/example/test
      credentials: { username: example, password: "\${{ secrets.GITHUB_TOKEN }}" }
    steps:
      - run: npm test
  publish:
    runs-on: ubuntu-latest
    permissions: { contents: write }
    steps:
      - run: npm publish
  provider:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
        env: { PROVIDER: "\${{ secrets.PROVIDER }}" }
  dependent:
    runs-on: ubuntu-latest
    needs: browser
    steps:
      - run: npm test
`)])
    expect(ci(inventory).jobs.map((job) => job.id)).toEqual(["ci.yml:deno"])
    expect(notReplayed(inventory).map((job) => [job.job, job.reasons.map((reason) => reason.feature)])).toEqual([
      ["ci.yml:browser", ["container"]],
      ["ci.yml:publish", ["write-permission"]],
      ["ci.yml:provider", ["secret"]],
      ["ci.yml:dependent", ["needs"]]
    ])
    expect(neededTools(inventory, "linux")).toEqual(["deno"])
    expect(ci(onMachine(inventory, "linux", new Map())).jobs).toEqual([])
    const installed = (version: string) =>
      onMachine(inventory, "linux", new Map([["deno", { program: "deno", version }]]))
    expect(installed("2.0.0").toolVersions).toEqual([
      { job: "ci.yml:deno", tool: "deno", asked: "v1.x", found: "2.0.0" }
    ])
    expect(installed("1.45.0").toolVersions).toBeUndefined()
  })

  it("records the tools setup actions stand for, with their job, and their version when it is known", () => {
    const { jobs, toolchains } = read(`
on: push
env: { BUN: 1.3.0 }
jobs:
  test:
    runs-on: ubuntu-latest
    strategy: { matrix: { go: ["1.22"] } }
    steps:
      - uses: oven-sh/setup-bun@v2
        with: { bun-version: "\${{ env.BUN }}" }
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - uses: actions/setup-go@v5
        with: { go-version: "1.\${{ matrix.go }}.x" }
      - uses: pnpm/action-setup@v4
      - uses: mlugg/setup-zig@v2
        with: { version: "" }
      - uses: actions/setup-python@v5
        with: { python-version: [a] }
      - uses: astral-sh/setup-uv@v9
        with: { version: "\${{ vars.UV }}" }
      - uses: hashicorp/setup-terraform@v3
        with: { terraform_version: "\${{ secrets.PIN }}" }
      - uses: actions/checkout@v4
`)
    const tool = (name: string, action: string) => ({ name, source: file, job: "ci.yml:test", action })
    expect(toolchains).toEqual([
      { ...tool("bun", "oven-sh/setup-bun@v2"), version: "1.3.0" },
      { ...tool("node", "actions/setup-node@v4"), version: "22" },
      // A matrix value stays as written: each variant of the job fills it in.
      { ...tool("go", "actions/setup-go@v5"), version: "1.${{ matrix.go }}.x" },
      tool("pnpm", "pnpm/action-setup@v4"),
      tool("zig", "mlugg/setup-zig@v2"),
      tool("python", "actions/setup-python@v5"),
      // A version from a value this file does not hold, or from a secret, is not a version.
      tool("uv", "astral-sh/setup-uv@v9"),
      tool("terraform", "hashicorp/setup-terraform@v3")
    ])
    // Each is left out as a step, but for the cache `actions/setup-go` keeps from version 4 on (`SetupCache.ts`);
    // the one that receives a secret keeps its job from running.
    expect(features(jobs[0] as Job).filter((feature) => feature === "host-action")).toHaveLength(9)
    expect(jobs[0]?.unsupported.filter((entry) => entry.feature !== "host-action")).toEqual([{
      feature: "secret",
      detail: `${file}: test step 8: hashicorp/setup-terraform@v3 receives PIN`
    }])
    expect(jobs[0]?.steps.map((step) => step.name)).toEqual(["actions/setup-go@v5", "Post actions/setup-go@v5"])
    // The version is a matrix value, so each variant's cache has a key of its own.
    expect(jobs[0]?.steps[0]?.runner).toContain("'setup-go-1.'")
  })

  it.each([
    ["ruby/setup-ruby@v1", "bundler-cache"],
    ["pnpm/action-setup@v4", "run_install"]
  ])("records unresolved install settings before replaying %s", (uses, input) => {
    const job = jobOf(withSteps([
      "      - uses: " + uses,
      "        with: { " + input + ": true }",
      "        env: { SETTING: \"${{ vars.SETTING }}\" }"
    ].join("\n")))
    expect(job.steps).toEqual([])
    expect(job.unsupported).toContainEqual({
      feature: "expression",
      detail: expect.stringContaining("sets SETTING from")
    })
  })

  it("reads a setup action outside any list by its name, and runs what it also runs", () => {
    const { jobs, toolchains } = read(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    env: { RAILS_ENV: test }
    steps:
      - uses: ruby/setup-ruby@v1
        with: { ruby-version: 3.4.6, bundler-cache: true }
      - name: Install with pnpm
        uses: pnpm/action-setup@v4
        with: { run_install: true }
      - run: bundle exec rake
  docs:
    runs-on: ubuntu-latest
    steps:
      - uses: ruby/setup-ruby@v1
        with: { bundler-cache: true, working-directory: docs }
      - run: bundle exec jekyll build
`)
    expect(toolchains.map((tool) => [tool.name, tool.job, tool.version])).toEqual([
      ["ruby", "ci.yml:test", "3.4.6"],
      ["pnpm", "ci.yml:test", undefined],
      ["ruby", "ci.yml:docs", undefined]
    ])
    expect(jobs[0]?.steps.map((step) => [step.name, step.command, step.env])).toEqual([
      ["ruby/setup-ruby@v1", "bundle config set --local path vendor/bundle\nbundle install --jobs 4", {
        RAILS_ENV: "test"
      }],
      ["Install with pnpm", "pnpm install", { RAILS_ENV: "test" }],
      [undefined, "bundle exec rake", { RAILS_ENV: "test" }]
    ])
    expect(features(jobs[0] as Job)).toEqual(["host-action", "host-action"])
    // What the action runs was not read, so the job is not run.
    expect(jobs[1]?.unsupported).toEqual([
      { feature: "host-action", detail: `${file}: ruby/setup-ruby@v1 has no command to run` },
      {
        feature: "uses",
        detail: `${file}: ruby/setup-ruby@v1 installs gems in a way that was not read (bundler-cache) (docs step 1)`
      }
    ])
  })
})

describe("readWorkflow setup actions and secrets", () => {
  it("does not run a job whose setup action receives a secret, and reads the token every job has as none", () => {
    const { jobs } = read(`
on: push
jobs:
  plan:
    runs-on: ubuntu-latest
    steps:
      - uses: hashicorp/setup-terraform@v3
        with:
          terraform_version: 1.9.0
          cli_config_credentials_token: \${{ secrets.TF_API_TOKEN }}
      - run: terraform plan
  sync:
    runs-on: ubuntu-latest
    steps:
      - uses: astral-sh/setup-uv@v9
        with:
          github-token: \${{ github.token }}
          enable-cache: true
      - uses: actions/setup-node@v4
        with: { token: "\${{ secrets.GITHUB_TOKEN }}" }
      - run: uv sync
`)
    expect(jobs[0]?.unsupported).toEqual([
      { feature: "host-action", detail: `${file}: hashicorp/setup-terraform@v3 has no command to run` },
      { feature: "secret", detail: `${file}: plan step 1: hashicorp/setup-terraform@v3 receives TF_API_TOKEN` }
    ])
    expect(features(jobs[1] as Job)).toEqual(["host-action", "host-action"])
  })
})

describe("readWorkflow remote cache credentials", () => {
  it("runs a job without its remote cache, as a pull request from a fork does, and still stops at any other secret", () => {
    // The variables left empty are named on each step where the files' jobs are joined into an inventory.
    const jobsOf = (text: string) => assemble("r", "c", [read(text)]).jobs
    const jobs = jobsOf(`
on: pull_request
env:
  TURBO_TOKEN: \${{ secrets.TURBO_TOKEN }}
  TURBO_TEAM: \${{ secrets.TURBO_TEAM }}
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm turbo run lint
      - run: pnpm turbo run build
        env: { TURBO_TEAM: acme }
  publish:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm publish
        env: { NPM_TOKEN: "\${{ secrets.NPM_TOKEN }}" }
`)
    expect(jobs[0]?.unsupported).toEqual([])
    expect(jobs[0]?.steps).toEqual([
      {
        id: "ci.yml:lint:1",
        command: "pnpm turbo run lint",
        cwd: "",
        env: { TURBO_TOKEN: "", TURBO_TEAM: "" },
        secrets: [],
        withheld: ["TURBO_TEAM", "TURBO_TOKEN"],
        runner: expect.any(String)
      },
      {
        id: "ci.yml:lint:2",
        command: "pnpm turbo run build",
        cwd: "",
        env: { TURBO_TOKEN: "", TURBO_TEAM: "acme" },
        secrets: [],
        withheld: ["TURBO_TOKEN"],
        runner: expect.any(String)
      }
    ])
    // No secret is passed, and none is named as received.
    expect(JSON.stringify(jobs[0])).not.toContain("secrets.")
    expect(jobs[1]?.steps[0]).toMatchObject({
      secrets: ["NPM_TOKEN"],
      secretEnv: { NPM_TOKEN: "NPM_TOKEN" },
      withheld: ["TURBO_TEAM", "TURBO_TOKEN"]
    })
  })
})

describe("readWorkflow malformed files", () => {
  const problem = (text: string) => {
    const { jobs, toolchains, unsupported } = readWorkflow(".github/workflows/bad.yaml", text)
    expect(toolchains).toEqual([])
    expect(jobs).toEqual([])
    return unsupported[0]
  }

  it("reports invalid YAML with its line", () => {
    expect(problem("on: push\njobs: [unclosed")).toMatchObject({
      feature: "malformed-file",
      detail: expect.stringMatching(/^\.github\/workflows\/bad\.yaml: \w+ at line \d+$/)
    })
  })

  it("reports YAML whose aliases cannot be expanded", () => {
    const aliases = Array.from({ length: 200 }, () => "*a").join(", ")
    expect(problem(`x: &a [1]\ny: [${aliases}]\njobs: {}`)?.detail).toContain("its aliases cannot be expanded")
  })

  it("reports a file with no jobs", () => {
    expect(problem("just a string")?.detail).toContain("it has no jobs mapping")
    expect(problem("on: push\njobs: []")?.detail).toContain("it has no jobs mapping")
  })

  it("copies problems of the workflow's own env onto every job", () => {
    const { jobs } = read(`
on: push
env: { DAYS: "\${{ github.retention_days }}" }
jobs:
  a: { runs-on: x, steps: [] }
  b: { runs-on: x, steps: [] }
`)
    const problem =
      `${file}: the workflow sets DAYS from github.retention_days: github.retention_days is known only on GitHub`
    expect(jobs.map((job) => details(job))).toEqual([[problem], [problem]])
  })
})

describe("preview package publication", () => {
  const inventory = (command: string) =>
    assemble("r", "c", [read(withSteps(`      - run: |
          pnpm run build
          ${command}`))])

  it("leaves out jobs that publish previews, including through package runners", () => {
    for (
      const command of [
        "pnpx pkg-pr-new publish --pnpm",
        "pnpm dlx pkg-pr-new@latest publish",
        "./node_modules/.bin/pkg-pr-new publish",
        "corepack pnpx pkg-pr-new publish",
        "corepack pnpm dlx pkg-pr-new publish",
        "npx --yes pkg-pr-new publish",
        "env CI=true bash -c 'pkg-pr-new publish'",
        "bunx pkg-pr-new publish --compact",
        "yarn dlx pkg-pr-new publish"
      ]
    ) {
      const result = inventory(command)
      expect(ci(result).jobs, command).toEqual([])
      expect(notReplayed(result)[0]?.reasons.map((reason) => reason.feature)).toContain("publish")
    }
    for (const command of ["echo pkg-pr-new publish", "pnpm run build", "pnpx pkg-pr-new --help"]) {
      expect(ci(inventory(command)).jobs, command).toHaveLength(1)
    }
  })
})

describe("pinned pnpm composite setup", () => {
  const setup = "wevm/actions/.github/actions/pnpm@e0e99cfdac7c74eadc3ee7281015c0bf0496d6ac"
  const coverage = "wevm/actions/vendor/codecov/codecov-action/v4.6.0@6b4fb98f9c9354b9cad7356d3b096dd3065093a2"
  const manifest = "{\"packageManager\":\"pnpm@12.16.1\"}"
  const steps = `      - uses: actions/checkout@v7
      - uses: ${setup}
        with: { node-version: '24.22.1', skip-cache: 'true' }
      - run: pnpm test
      - uses: ${coverage}`
  const inventory = (body: string, root = manifest, applied = false) =>
    assemble("r", "c", [readWorkflow(file, withSteps(body), {
      read: (path) => path === "package.json" ? root : undefined,
      applied
    })])

  it("models the pinned tools and Bash install while keeping the exact coverage upload on the runner", () => {
    const result = inventory(steps)
    const jobs = ci(result).jobs
    expect(jobs).toHaveLength(1)
    expect(result.toolchains).toMatchObject([
      { name: "node", version: "24.22.1", action: setup },
      { name: "pnpm", version: "12.16.1", action: setup }
    ])
    expect(jobs[0]?.steps.map((s) => s.command)).toEqual(["pnpm install", "pnpm test"])
    expect(jobs[0]?.steps[0]?.runner).toContain("pipefail")
    expect(jobs[0]?.kept).toEqual([{ uses: coverage, after: "ci.yml:test:2" }])
  })

  it("checks defaults and accepts only valid skip-cache values and an exact pnpm version", () => {
    const defaults = inventory(steps.replace("node-version: '24.22.1', ", ""))
    expect(defaults.toolchains.find((tool) => tool.name === "node")?.version).toBe("22.18.0")
    expect(ci(defaults).jobs).toHaveLength(1)
    const withCache = inventory(steps.replace("skip-cache: 'true'", "skip-cache: 'false'"))
    expect(ci(withCache).jobs).toHaveLength(1)
    const noWith = inventory(steps.replace("\n        with: { node-version: '24.22.1', skip-cache: 'true' }", ""))
    expect(ci(noWith).jobs).toHaveLength(1)
    for (const value of ["1", "yes", "on", "null", "'true '", "[]"]) {
      expect(ci(inventory(steps.replace("'true'", value))).jobs, value).toEqual([])
    }
    const versionFile = `      - uses: actions/checkout@v7
      - uses: actions/setup-node@v6
        with: { node-version-file: package.json }
      - run: npm test`
    expect(ci(inventory(versionFile, "24.22.1")).jobs).toEqual([])
  })

  it("declines an unknown pin, changed input, unverified checkout or result-dependent upload", () => {
    for (
      const text of [
        steps.replace(setup, setup + "0"),
        steps.replace(setup, setup.split("@")[0] + "@main"),
        steps.replace(coverage, coverage + "0"),
        steps.replace("skip-cache: 'true'", "skip-cache: '${{ github.ref }}'"),
        steps.replace("24.22.1", "lts/*"),
        steps.replace("24.22.1", "${{ secrets.NODE }}"),
        steps.replace("with: {", "with: { token: test,"),
        steps.replace("actions/checkout@v7", "actions/checkout@v7\n      - run: echo changed"),
        steps.replace("      - uses: actions/checkout@v7", ""),
        steps + "\n        with: { fail_ci_if_error: true }"
      ]
    ) expect(ci(inventory(text)).jobs, text).toEqual([])
    for (
      const root of ["", "{}", "null", "{\"packageManager\":\"pnpm@latest\"}", "{\"packageManager\":\"npm@11.0.0\"}"]
    ) {
      expect(ci(inventory(steps, root)).jobs, root).toEqual([])
    }
    expect(ci(inventory(steps, manifest, true)).jobs).toEqual([])
  })

  it("unwraps vendored rust-cache and nick-fields/retry while enforcing secrets and rejecting unsafe retry options", () => {
    const ok = inventory(`      - uses: actions/checkout@v7
      - uses: wevm/actions/vendor/Swatinem/rust-cache/v2.9.2@6b4fb98f9c9354b9cad7356d3b096dd3065093a2
      - uses: wevm/actions/vendor/nick-fields/retry/v3.0.2@a48ae01b0813ecd847b1edfaaff27c7271c9a6fb
        with:
          timeout_minutes: 10
          max_attempts: 3
          command: pnpm test`)
    expect(ci(ok).jobs).toHaveLength(1)
    expect(ci(ok).jobs[0]?.steps.map((s) => s.command)).toEqual(["pnpm test"])

    // Secrets in retry step env must still block the job.
    const withSecret = inventory(`      - uses: actions/checkout@v7
      - uses: wevm/actions/vendor/nick-fields/retry/v3.0.2@a48ae01b0813ecd847b1edfaaff27c7271c9a6fb
        with:
          command: pnpm test
        env:
          FORK_URL: \${{ secrets.FORK_URL }}`)
    expect(ci(withSecret).jobs).toEqual([])

    // Unsafe retry options (new_command_on_retry, continue_on_error: true) must still block.
    const unsafeRetry = inventory(`      - uses: actions/checkout@v7
      - uses: wevm/actions/vendor/nick-fields/retry/v3.0.2@a48ae01b0813ecd847b1edfaaff27c7271c9a6fb
        with:
          command: pnpm test
          new_command_on_retry: pnpm test --retry`)
    expect(ci(unsafeRetry).jobs).toEqual([])
  })
})

describe("scoped id-token: write permissions during local replay", () => {
  const read = (yaml: string, applied = false) =>
    readWorkflow(file, yaml, {
      repository: "acme/app",
      defaultBranch: "main",
      applied,
      read: (p) =>
        p === ".github/actions/setup/action.yml"
          ? `inputs:\n  token: { default: "" }\nruns:\n  using: composite\n  steps:\n    - if: inputs.token != ''\n      shell: bash\n      run: echo auth\n`
          : undefined
    })

  it("allows id-token: write for local replay when contents is read-only and all OIDC consumers are recognized result or stripped cache steps", () => {
    const codecov = read(`
on: pull_request
permissions:
  contents: read
jobs:
  test:
    permissions:
      id-token: write
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: pnpm test
      - uses: codecov/codecov-action@v5
`)
    expect(codecov.jobs[0]?.unsupported.filter((u) => u.feature === "write-permission")).toEqual([])

    const flakiness = read(`
on: pull_request
jobs:
  test:
    permissions:
      id-token: write
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: pnpm test
      - uses: flakiness/authenticate-fork-prs@b84c39fb86796b063a9152bdec3020b71c870477
        with: { flakiness-project: vitest/vitest }
`)
    expect(flakiness.jobs[0]?.unsupported.filter((u) => u.feature === "write-permission")).toEqual([])

    const cacheAuth = read(`
on: pull_request
jobs:
  test:
    permissions:
      contents: read
      id-token: write
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: ./.github/actions/setup
        with:
          token: \${{ secrets.T3_TASK_CACHE_READ_TOKEN }}
      - run: pnpm test
`)
    expect(cacheAuth.jobs[0]?.unsupported.filter((u) => u.feature === "write-permission")).toEqual([])
  })

  it("still blocks id-token: write when other write scopes exist, no recognized OIDC consumer is present, shell reads OIDC env vars, or applied is true", () => {
    const publish = read(`
on: pull_request
jobs:
  publish:
    permissions:
      id-token: write
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm publish --provenance
`)
    expect(publish.jobs[0]?.unsupported.map((u) => u.feature)).toContain("write-permission")

    const shellOidc = read(`
on: pull_request
jobs:
  test:
    permissions:
      id-token: write
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: 'curl -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL"'
      - uses: codecov/codecov-action@v5
`)
    expect(shellOidc.jobs[0]?.unsupported.map((u) => u.feature)).toContain("write-permission")

    const withContentsWrite = read(`
on: pull_request
jobs:
  test:
    permissions:
      contents: write
      id-token: write
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: pnpm test
      - uses: codecov/codecov-action@v5
`)
    expect(withContentsWrite.jobs[0]?.unsupported.map((u) => u.feature)).toContain("write-permission")

    const applied = read(
      `
on: pull_request
jobs:
  test:
    permissions:
      id-token: write
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: pnpm test
      - uses: codecov/codecov-action@v5
`,
      true
    )
    expect(applied.jobs[0]?.unsupported.map((u) => u.feature)).toContain("write-permission")
  })
})

it("supports Deno setup from a version file in both replay and generated workflows", () => {
  const steps = withSteps(`      - uses: actions/checkout@v4
      - uses: denoland/setup-deno@667a34cdef165d8d2b2e98dde39547c9daac7282
        with: { deno-version-file: .tool-versions }
      - run: deno test`)
  const inventory = (applied: boolean) =>
    assemble("r", "c", [readWorkflow(file, steps, {
      read: (path) => path === ".tool-versions" ? "deno 2.4.5" : undefined,
      applied
    })])
  for (const applied of [false, true]) {
    const parsed = inventory(applied)
    expect(ci(parsed).jobs).toHaveLength(1)
    expect(parsed.toolchains).toContainEqual(expect.objectContaining({
      name: "deno",
      version: "2.4.5",
      action: "denoland/setup-deno@667a34cdef165d8d2b2e98dde39547c9daac7282"
    }))
  }
})

it("reads .tool-versions after pnpm/action-setup run_install but still blocks after user shell steps", () => {
  const afterSetupInstall = withSteps(`      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with:
          cache: true
          run_install: true
      - uses: actions/setup-node@v6
        with:
          node-version-file: '.tool-versions'
      - run: pnpm test`)
  const afterUserRun = withSteps(`      - uses: actions/checkout@v4
      - run: echo "nodejs 22.0.0" > .tool-versions
      - uses: actions/setup-node@v6
        with:
          node-version-file: '.tool-versions'
      - run: pnpm test`)
  const read = (path: string) => path === ".tool-versions" ? "nodejs 24.21.0\npnpm 12.6.0\n" : undefined
  for (const applied of [false, true]) {
    const ok = assemble("r", "c", [readWorkflow(file, afterSetupInstall, { read, applied })])
    expect(ci(ok).jobs).toHaveLength(1)
    expect(ok.toolchains).toContainEqual(expect.objectContaining({ name: "node", version: "24.21.0" }))

    const blocked = assemble("r", "c", [readWorkflow(file, afterUserRun, { read, applied })])
    expect(ci(blocked).jobs).toEqual([])
    expect(blocked.jobs[0]?.unsupported).toContainEqual({
      feature: "uses",
      detail: expect.stringContaining("node-version-file")
    })
  }
})

it("models biomejs/setup-biome so dependent lint jobs stay eligible", () => {
  const workflow = `
on: [push]
jobs:
  biome-lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: biomejs/setup-biome@77af1e9ce0cc32955e83b0c3e30c28ae3b81cab7
      - run: biome ci
  lint:
    runs-on: ubuntu-latest
    needs: biome-lint
    steps:
      - uses: actions/checkout@v4
      - run: pnpm run lint
`
  const parsed = assemble("r", "c", [readWorkflow(file, workflow, { applied: true })])
  expect(ci(parsed).jobs.map((job) => job.id).sort()).toEqual(["ci.yml:biome-lint", "ci.yml:lint"])
  expect(parsed.toolchains).toContainEqual(expect.objectContaining({
    name: "biome",
    action: "biomejs/setup-biome@77af1e9ce0cc32955e83b0c3e30c28ae3b81cab7"
  }))
})

describe("a matrix version passed through a guarded Deno setup", () => {
  const workflow = `
on: push
jobs:
  types:
    runs-on: namespace-profile-linux-small
    strategy:
      matrix:
        include:
          - { name: Check, deno: "", command: "pnpm check-tsc" }
          - { name: Deno, deno: v2.9.6, command: "deno check ." }
          - { name: Tests, deno: "", command: "pnpm test-types" }
    steps:
      - uses: actions/checkout@v6
      - uses: ./.github/actions/setup
        with:
          deno-version: \${{ matrix.deno }}
      - run: \${{ matrix.command }}
`
  const setup = `
inputs:
  deno-version:
    required: false
runs:
  using: composite
  steps:
    - uses: actions/setup-node@v6
      with:
        node-version: "26.12.1"
    - uses: denoland/setup-deno@22d081ff2d3a40755e97629de92e3bcbfa7cf2ed
      if: \${{ inputs.deno-version != '' }}
      with:
        deno-version: \${{ inputs.deno-version }}
    - run: pnpm install
      shell: bash
`
  const inventory = (text = workflow, action = setup, applied = false) =>
    assemble("r", "c", [readWorkflow(file, text, {
      read: (path) => path === ".github/actions/setup/action.yaml" ? action : undefined,
      applied
    })])
  const node = { program: "node", version: "26.12.1" }
  const onlyNode = new Map([["node", node]])

  it("checks Deno only on the variants that run its setup", () => {
    const result = inventory()
    expect(result.jobs[0]?.unsupported.filter((x) => x.feature === "uses")).toEqual([])
    const job = ci(result).jobs[0]!
    expect(job.matrix).toHaveLength(3)
    expect(result.toolchains.find((tool) => tool.name === "deno")?.whenNonEmpty).toBe("deno")
    expect(job.steps.map((s) => s.command)).toEqual(["pnpm install", "${{ matrix.command }}"])
    expect(result.toolchains.find((tool) => tool.name === "deno")?.version).toBe("${{ matrix.deno }}")
    expect([...neededTools(result, "linux")].sort()).toEqual(["deno", "node"])
    expect(onMachine(result, "linux", onlyNode).jobs[0]?.unsupported).toContainEqual({
      feature: "missing-tool",
      detail: "deno v2.9.6"
    })
    for (const row of job.matrix) {
      const selected = oneVariant(job.id, row)(result)
      const eligible = (version?: string) => {
        const tools = new Map(onlyNode)
        if (version) tools.set("deno", { program: "deno", version })
        return ci(onMachine(selected, "linux", tools, true)).jobs.length
      }
      if (row["name"] === "Deno") {
        expect(eligible()).toBe(0)
        expect(eligible("2.9.5")).toBe(0)
        expect(eligible("2.9.6")).toBe(1)
      } else {
        expect(neededTools(selected, "linux")).toEqual(["node"])
        expect(eligible()).toBe(1)
        expect(eligible("2.9.5")).toBe(1)
      }
    }
  })

  it("keeps other Deno requirements even when this step is skipped", () => {
    const result = inventory(
      workflow,
      setup + `
    - uses: denoland/setup-deno@v2
      with: { deno-version: v2.9.5 }
`
    )
    const job = ci(result).jobs[0]!
    const first = oneVariant(job.id, job.matrix[0]!)(result)
    expect(neededTools(first, "linux")).toContain("deno")
    expect(ci(onMachine(first, "linux", onlyNode, true)).jobs).toHaveLength(0)
    expect(
      onMachine(first, "linux", new Map([...onlyNode, ["deno", { program: "deno", version: "2.9.4" }]])).toolVersions
    )
      .toEqual([{ job: job.id, tool: "deno", asked: "v2.9.5", found: "2.9.4" }])
  })

  it("requires a single version axis with at least one active Deno variant", () => {
    for (
      const result of [
        inventory(workflow.replace("v2.9.6", "''")),
        inventory(workflow, setup.replace("deno-version: ${{ inputs.deno-version }}", "deno-version: [v2.9.6]")),
        inventory(workflow, setup.replace("deno-version: ${{", "deno-version: v${{"))
      ]
    ) {
      expect(result.jobs[0]?.unsupported).toContainEqual({
        feature: "uses",
        detail: expect.stringContaining("needs an explicit numeric Deno version")
      })
      expect(result.toolchains.find((tool) => tool.name === "deno")?.whenNonEmpty).toBeUndefined()
      expect(ci(result).jobs).toEqual([])
    }
  })

  it("refuses ambiguous versions, mismatched guards, extra setup options and generated workflows", () => {
    for (
      const text of [
        workflow.replace("v2.9.6", "canary"),
        workflow.replace("v2.9.6", "2.9"),
        workflow.replace("deno: v2.9.6, ", ""),
        workflow.replace("matrix.deno", "steps.resolve.outputs.version")
          .replace(
            "      - uses: ./",
            "      - id: resolve\n        run: echo version=2.9.6 >> $GITHUB_OUTPUT\n      - uses: ./"
          )
      ]
    ) expect(ci(inventory(text)).jobs).toEqual([])
    for (
      const action of [
        setup.replace("inputs.deno-version != ''", "matrix.name != ''"),
        setup.replace("!= ''", "== ''"),
        setup.replace("!= ''", "!= '' || always()"),
        setup.replace("inputs.deno-version != ''", "true"),
        setup.replace("deno-version: ${{ inputs.deno-version }}", "deno-version: v${{ inputs.deno-version }}"),
        setup.replace("deno-version: ${{ inputs.deno-version }}", "deno-version: ${{ matrix.deno + 1 }}"),
        setup.replace("deno-version: ${{", "cache: true\n        deno-version: ${{"),
        setup.replace("deno-version: ${{", "deno-version-file: deno.txt\n        deno-version: ${{")
      ]
    ) expect(ci(inventory(workflow, action)).jobs).toEqual([])
    expect(features(inventory(workflow, setup, true).jobs[0]!)).toContain("condition")
  })
})

describe("real-world workflow coverage improvements", () => {
  it("models Swatinem/rust-cache safely and still enforces checkout, env, secret, and option boundaries", () => {
    const { jobs } = readWorkflow(
      file,
      `
on: pull_request
jobs:
  ok:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: dtolnay/rust-toolchain@stable
      - id: rc
        uses: Swatinem/rust-cache@v2
        with: { workspaces: packages/compiler }
      - run: echo "hit=\${{ steps.rc.outputs.cache-hit }}"
  reads-unknown-output:
    runs-on: ubuntu-latest
    steps:
      - id: rc
        uses: Swatinem/rust-cache@v2
      - run: echo "\${{ steps.rc.outputs.other }}"
  reads-cargo-inc:
    runs-on: ubuntu-latest
    steps:
      - uses: Swatinem/rust-cache@v2
      - run: echo "$CARGO_INCREMENTAL"
  stale-pin:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: Swatinem/rust-cache@v2
      - uses: actions/setup-node@v4
        with: { node-version-file: .nvmrc }
      - run: node -v
  with-secret:
    runs-on: ubuntu-latest
    steps:
      - uses: Swatinem/rust-cache@v2
        with: { env-vars: "\${{ secrets.CARGO_REG_TOKEN }}" }
      - run: cargo test
  bad-options:
    runs-on: ubuntu-latest
    steps:
      - uses: Swatinem/rust-cache@v2
        with: { cmd-format: "sccache {}" }
      - uses: Swatinem/rust-cache@v2
        with: { cache-provider: warpbuild }
      - uses: Swatinem/rust-cache@v2
        with: { lookup-only: true }
      - uses: Swatinem/rust-cache@v2
        with: "not-a-mapping"
      - run: cargo test
`,
      { read: (p) => p === ".nvmrc" ? "24.0.0\n" : undefined }
    )
    expect(features(jobs[0]!)).toEqual(["host-action", "host-action", "host-action"])
    expect(jobs[0]?.steps[0]?.command).toBe("echo \"hit=\"")
    expect(features(jobs[1]!)).toContain("expression")
    expect(features(jobs[2]!)).toContain("runner-variable")
    expect(features(jobs[3]!)).toContain("uses")
    expect(features(jobs[4]!)).toContain("secret")
    expect(jobs[5]?.unsupported.filter((entry) => entry.feature === "uses")).toHaveLength(4)
  })

  it("accepts runs-on with labels-only mapping and still rejects runner groups", () => {
    const { jobs } = read(`
on: pull_request
jobs:
  single:
    runs-on:
      labels: ubuntu-latest
    steps: [{ run: echo ok }]
  list:
    runs-on:
      labels: [ubuntu-latest, x64]
    steps: [{ run: echo ok }]
  grouped:
    runs-on:
      group: fleet
      labels: ubuntu-latest
    steps: [{ run: echo ok }]
  bad-labels:
    runs-on:
      labels: 42
    steps: [{ run: echo ok }]
`)
    expect(jobs[0]?.runsOn).toBe("ubuntu-latest")
    expect(jobs[0]?.unsupported).toEqual([])
    expect(jobs[1]?.runsOn).toBe("ubuntu-latest,x64")
    expect(jobs[1]?.unsupported).toEqual([])
    expect(features(jobs[2]!)).toContain("runner")
    expect(features(jobs[3]!)).toContain("runner")
  })

  it("allows optional string matrix keys alongside runtime outputs, while keeping numeric keys typed", () => {
    const { jobs } = read(`
on: pull_request
jobs:
  optional-str:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        include:
          - { name: default }
          - { name: firefox, browser: firefox }
    steps:
      - id: cache
        uses: actions/cache@v4
        with: { path: .cache, key: k }
      - if: matrix.browser && matrix.browser != 'chromium' && steps.cache.outputs.cache-hit != 'true'
        run: echo "install \${{ matrix.browser }}"
  optional-num:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        include:
          - { name: a }
          - { name: b, count: 0 }
    steps:
      - id: step1
        run: echo "ok=1" >> "$GITHUB_OUTPUT"
      - if: matrix.count && steps.step1.outputs.ok == '1'
        run: echo hi
`)
    expect(jobs[0]?.unsupported.filter((entry) => entry.feature !== "host-action")).toEqual([])
    expect(features(jobs[1]!)).toContain("expression")
  })

  it("resolves composite expression shells and skips Windows-only PowerShell steps on cross-OS matrices", () => {
    const action = `
inputs:
  shell:
    default: bash
runs:
  using: composite
  steps:
    - if: inputs.shell == 'bash'
      shell: bash
      run: echo posix
    - if: inputs.shell != 'bash'
      shell: \${{ inputs.shell }}
      run: Write-Host win
`
    const literalAction = `
inputs:
  shell:
    default: bash
runs:
  using: composite
  steps:
    - shell: \${{ inputs.shell }}
      run: echo literal
`
    const readFile = (p: string) =>
      p === ".github/actions/run/action.yml"
        ? action
        : p === ".github/actions/lit/action.yml"
        ? literalAction
        : undefined
    const { jobs } = readWorkflow(
      file,
      `
on: pull_request
jobs:
  cross-os:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest, windows-latest]
    steps:
      - uses: ./.github/actions/run
        with:
          shell: \${{ matrix.os == 'windows-latest' && 'pwsh' || 'bash' }}
  literal-input:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/lit
        with: { shell: bash }
  cross-os-all-bash:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest]
    steps:
      - uses: ./.github/actions/lit
        with:
          shell: \${{ matrix.os == 'windows-latest' && 'pwsh' || 'bash' }}
  linux-pwsh:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest]
    steps:
      - uses: ./.github/actions/lit
        with:
          shell: \${{ matrix.os == 'ubuntu-latest' && 'pwsh' || 'bash' }}
  mixed-posix:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
    steps:
      - uses: ./.github/actions/lit
        with:
          shell: \${{ matrix.os == 'ubuntu-latest' && 'bash' || 'sh' }}
  runtime-shell:
    runs-on: ubuntu-latest
    steps:
      - id: pick
        run: echo "s=bash" >> "$GITHUB_OUTPUT"
      - shell: \${{ steps.pick.outputs.s }}
        run: echo nope
  secret-shell:
    runs-on: ubuntu-latest
    steps:
      - shell: \${{ secrets.MY_SHELL }}
        run: echo nope
  literal-bad:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/lit
        with: { shell: pwsh }
  matrix-runtime-and-bad-format:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest]
    steps:
      - id: pick
        run: echo "s=bash" >> "$GITHUB_OUTPUT"
      - if: \${{ !startsWith(matrix.os, 'windows') }}
        shell: \${{ steps.pick.outputs.s }}
        run: echo nope
      - if: \${{ !startsWith(matrix.os, 'windows') }}
        shell: \${{ format('{9}', matrix.os) }}
        run: echo nope
`,
      { read: readFile }
    )
    expect(jobs[0]?.unsupported.map((entry) => entry.feature)).toEqual(["condition-false"])
    expect(jobs[0]?.steps.map((step) => step.command)).toEqual(["echo posix"])
    expect(jobs[1]?.unsupported).toEqual([])
    expect(jobs[2]?.unsupported).toEqual([])
    expect(features(jobs[3]!)).toContain("shell")
    expect(features(jobs[4]!)).toContain("shell")
    expect(features(jobs[5]!)).toContain("shell")
    expect(features(jobs[6]!)).toContain("shell")
    expect(jobs[7]?.unsupported.map((entry) => entry.feature)).toContain("shell")
    expect(jobs[8]?.unsupported.filter((entry) => entry.feature === "shell")).toHaveLength(2)
  })

  it("conservatively evaluates dorny/paths-filter and inert-diff gates in if conditions while keeping run/env fail-closed", () => {
    const parsed = readWorkflow(
      file,
      `
on: pull_request
jobs:
  changes:
    runs-on: ubuntu-latest
    outputs:
      lang: \${{ steps.filter.outputs.lang }}
      inert: \${{ steps.detect.outputs.inert }}
    steps:
      - uses: actions/checkout@v4
      - id: filter
        uses: dorny/paths-filter@v3
        with:
          filters: |
            lang:
              - 'packages/lang/**'
      - id: detect
        run: echo "inert=false" >> "$GITHUB_OUTPUT"
  test-lang:
    needs: changes
    if: needs.changes.outputs.lang == 'true'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: pnpm test:lang
  fixtures:
    needs: changes
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - if: needs.changes.outputs.inert != 'true'
        run: pnpm fixtures:check
  leaks-output:
    needs: changes
    runs-on: ubuntu-latest
    steps:
      - run: echo \${{ needs.changes.outputs.lang }}
`,
      { repository: "acme/repo", defaultBranch: "main" }
    )
    const byId = new Map(parsed.jobs.map((job) => [job.id, job]))
    const testLang = byId.get("ci.yml:test-lang")!
    const fixtures = byId.get("ci.yml:fixtures")!
    const leaks = byId.get("ci.yml:leaks-output")!
    expect(testLang.unsupported.every((entry) => entry.feature === "host-action" || entry.feature === "trigger-filter"))
      .toBe(true)
    expect(testLang.steps.map((step) => step.command)).toEqual(["pnpm test:lang"])
    expect(fixtures.unsupported.every((entry) => entry.feature === "host-action" || entry.feature === "trigger-filter"))
      .toBe(true)
    expect(fixtures.steps.map((step) => step.command)).toEqual(["pnpm fixtures:check"])
    // Reading needs.changes.outputs.* inside a run command still fails closed.
    expect(leaks.unsupported.some((entry) => entry.feature === "expression")).toBe(true)
  })

  it("decouples downstream jobs from external and Windows-only reusable workflow prerequisites", () => {
    const parsed = readWorkflow(
      file,
      `
on: push
jobs:
  quality-check:
    uses: org/workflows/.github/workflows/nested-quality.yml@v1
  coverage-win:
    needs: quality-check
    uses: ./.github/workflows/coverage-win.yml
  coverage-nix:
    needs: quality-check
    uses: ./.github/workflows/coverage-nix.yml
  test-unit:
    needs: [quality-check, coverage-nix, coverage-win]
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm test
`,
      {
        repository: "acme/repo",
        defaultBranch: "main",
        read: (path) =>
          path === ".github/workflows/coverage-win.yml"
            ? "on: workflow_call\njobs:\n  win:\n    runs-on: windows-latest\n    steps:\n      - run: npm test\n"
            : path === ".github/workflows/coverage-nix.yml"
            ? "on: workflow_call\njobs:\n  nix:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n"
            : undefined
      }
    )
    const byId = new Map(parsed.jobs.map((job) => [job.id, job]))
    expect(byId.get("ci.yml:quality-check")?.unsupported.some((entry) => entry.feature === "uses")).toBe(true)
    expect(byId.get("ci.yml:coverage-nix/nix")?.needs).toEqual([])
    expect(byId.get("ci.yml:test-unit")?.needs).toEqual(["ci.yml:coverage-nix"])
  })
})

describe("replaying workflow action boundaries", () => {
  const retry = (inputs: string) =>
    jobOf(withSteps(`      - uses: nick-fields/retry@v3
${inputs === "" ? "" : `        with: ${inputs}`}`))

  it.each([
    ["", "requires a mapping of inputs"],
    ["{ retry_on: timeout, command: pnpm test }", "unmodeled retry_on"],
    ["{ command: '  ' }", "requires a command"],
    ["{ command: pnpm test, timeout_minutes: -1 }", "timeout_minutes"]
  ])("rejects invalid retry settings before scheduling the command (%s)", (inputs, reason) => {
    const job = retry(inputs)
    expect(details(job).join(" ")).toContain(reason)
    expect(job.steps).toEqual([])
  })

  it("preserves the retry working directory and flags best-effort commands and secret inputs", () => {
    const job = retry(
      "{ command: pnpm test, shell: bash, working_directory: web, retry_on: any, continue_on_error: false }"
    )
    expect(job.steps).toMatchObject([{ command: "pnpm test", cwd: "web" }])
    expect(job.unsupported).toEqual([])
    expect(features(retry("{ command: pnpm test, continue_on_error: true }"))).toContain("continue-on-error")
    expect(details(retry("{ command: pnpm test, max_attempts: '${{ secrets.COUNT }}' }")).join(" ")).toContain("COUNT")
    expect(features(retry("{ command: pnpm test, retry_on: error, shell: fish }"))).toContain("shell")
  })

  it("retains retry outcome conditions without inventing action outputs", () => {
    const job = jobOf(withSteps(`      - id: try
        if: hashFiles('package.json') != ''
        uses: nick-fields/retry@v3
        with: { command: pnpm test }
      - if: steps.try.outcome == 'success'
        run: echo passed
      - run: echo \${{ steps.try.outputs.unavailable }}`))
    expect(job.steps.map((step) => step.command)).toEqual(["pnpm test", "echo passed"])
    expect(features(job)).toContain("expression")
  })

  it("recognizes only declared map filters and keeps unknown gate outputs unresolved", () => {
    const source = `
on: push
jobs:
  audit:
    runs-on: ubuntu-latest
    outputs:
      touched: \${{ steps.changed.outputs['Web'] }}
      other: \${{ steps.changed.outputs.missing }}
      decorated: prefix-\${{ steps.changed.outputs.web }}
    steps:
      - id: changed
        uses: dorny/paths-filter@v3
        with:
          filters: { Web: ['web/**'] }
      - if: steps.changed.outputs.web == 'true'
        run: echo changed
  test:
    needs: audit
    if: needs.audit.outputs.touched == 'true'
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test
`
    expect(jobOf(source, "ci.yml:audit").steps.map((step) => step.command)).toEqual(["echo changed"])
    expect(features(jobOf(source))).toContain("trigger-filter")
    expect(features(jobOf(source.replace("audit.outputs.touched", "audit.outputs.other")))).toContain("condition")
    expect(features(jobOf(source.replace("audit.outputs.touched", "audit.outputs.decorated")))).toContain("condition")
    const repeated = source.replace(
      "if: needs.audit.outputs.touched == 'true'",
      "if: needs.audit.outputs.touched && needs.audit.outputs.touched"
    )
    expect(details(jobOf(repeated)).filter((line) => line.includes("evaluates needs.audit."))).toHaveLength(1)
    for (const unknown of ["needs.audit.result", "needs.missing.outputs.touched"]) {
      expect(features(jobOf(source.replace("needs.audit.outputs.touched", unknown)))).toContain("condition")
    }
    expect(
      features(
        jobOf(source.replace("if: steps.changed.outputs.web", "if: steps.changed.outputs.unknown"), "ci.yml:audit")
      )
    ).toContain("condition")
    const malformed = source.replace("{ Web: ['web/**'] }", "{}")
    expect(features(jobOf(malformed))).toContain("condition")
    expect(details(jobOf(malformed, "ci.yml:audit")).join(" ")).toContain("no readable filters")
    const repeatedStep = source.replace(
      "      - run: pnpm test",
      `      - if: needs.audit.outputs.touched && needs.audit.outputs.touched
        run: pnpm test`
    )
    expect(details(jobOf(repeatedStep)).filter((line) => line.includes("step 1 evaluates needs.audit."))).toHaveLength(
      1
    )
    const blocked = source.replace("echo changed", "echo ${{ secrets.WEB }}")
    expect(jobOf(blocked).needs).toEqual([])
    expect(details(jobOf(blocked)).join(" ")).toContain("decoupled")
  })

  it.each(["{}", "'{}'", "'['", "'[]'", "false"])("rejects unreadable path filters (%s)", (filters) => {
    const job = jobOf(withSteps(`      - uses: dorny/paths-filter@v3
        with:
          token: \${{ secrets.TOKEN }}
          filters: ${filters}`))
    expect(details(job).join(" ")).toContain("no readable filters")
    expect(details(job).join(" ")).toContain("TOKEN")
  })

  it.each([
    ["Detect changes", "prepare", "start", true],
    ["Prepare", "Find paths", "start", true],
    ["Prepare", "Setup", "check_diff", true],
    ["Prepare", "Setup", "start", false]
  ])("uses gate hints from %s / %s / %s only when present", (name, step, id, gated) => {
    const job = jobOf(`on: push
jobs:
  audit:
    name: ${name}
    runs-on: ubuntu-latest
    outputs:
      inert: \${{ steps.${id}.outputs.inert }}
    steps:
      - id: ${id}
        name: ${step}
        uses: actions/checkout@v4
  test:
    needs: audit
    if: needs.audit.outputs.inert != 'true'
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test`)
    expect(features(job).includes("condition")).toBe(!gated)
    expect(details(job).some((line) => line.includes("conservatively as 'false'"))).toBe(gated)
  })

  it("does not record a setup version when its expression evaluates to empty text", () => {
    const workflow = read(withSteps(
      `      - run: echo preparing
      - uses: actions/setup-node@v4
        with: { node-version: "\${{ env.NODE_PIN }}" }
      - run: node test.js`,
      "    env: { NODE_PIN: \"\" }"
    ))
    expect(workflow.toolchains.map((tool) => [tool.name, tool.version])).toEqual([["node", undefined]])
  })

  it("blocks an id-token job that reads an OIDC request URL from a step environment", () => {
    const job = jobOf(withSteps(
      `      - run: node test.js
        env: { URL: "$ACTIONS_ID_TOKEN_REQUEST_URL" }
      - uses: codecov/codecov-action@v5
        with: { use_oidc: true }`,
      "    permissions: { id-token: write }"
    ))
    expect(features(job)).toContain("write-permission")
  })

  it("keeps write permissions visible for missing workflows and malformed jobs", () => {
    for (const declaration of ["uses: ./.github/workflows/missing.yml", "steps: false"]) {
      const job = jobOf(`on: push
jobs:
  test:
    permissions: { id-token: write }
    ${declaration}`)
      expect(features(job)).toContain("write-permission")
    }
  })

  it("reuses a called workflow without losing or forwarding its cache credentials", () => {
    const called = `on: workflow_call
jobs:
  check:
    runs-on: ubuntu-latest
    env:
      BUILD_CACHE_READ_TOKEN: \${{ secrets.BUILD_CACHE_READ_TOKEN }}
    steps:
      - run: pnpm test`
    const reads: string[] = []
    const result = readWorkflow(
      file,
      `on: push
permissions: { id-token: write }
jobs:
  first:
    uses: ./.github/workflows/check.yml
  second:
    uses: ./.github/workflows/check.yml`,
      {
        read: (path) => {
          reads.push(path)
          return called
        }
      }
    )
    expect(reads).toEqual([".github/workflows/check.yml"])
    const checks = result.jobs.filter((job) => job.id.endsWith("/check"))
    expect(checks).toHaveLength(2)
    for (const check of checks) {
      expect(features(check)).not.toContain("write-permission")
      expect(check.steps).toMatchObject([{ env: { BUILD_CACHE_READ_TOKEN: "" }, secrets: [] }])
    }
  })

  it("retains a called job's write restriction and only drops a fully Windows matrix prerequisite", () => {
    const jobs = (os: string, runner = "runs-on: ${{ matrix.os }}") =>
      readWorkflow(
        file,
        `
on: push
jobs:
  build:
    permissions: { id-token: write }
    uses: ./.github/workflows/build.yml
  test:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test
`,
        {
          read: (path) =>
            path === ".github/workflows/build.yml" ?
              `
on: workflow_call
jobs:
  binary:
    strategy: { matrix: { os: [${os}] } }
    ${runner}
    steps:
      - run: pnpm build
` :
              undefined
        }
      ).jobs
    expect(jobs("windows-2022", "").find((job) => job.name === "test")?.needs).toEqual(["ci.yml:build"])
    const windows = jobs("windows-2022, windows-2025")
    expect(features(windows[0]!)).toContain("write-permission")
    expect(windows.find((job) => job.name === "test")?.needs).toEqual([])
    expect(jobs("windows-2022, ubuntu-latest").find((job) => job.name === "test")?.needs).toEqual(["ci.yml:build"])
  })
})
