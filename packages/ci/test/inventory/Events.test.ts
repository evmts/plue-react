/**
 * The same generated targets see the event that started this run. A replay
 * still measures a single representative event from the checkout.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import { spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, expect, it } from "vitest"
import { parse } from "yaml"
import { WorkflowEvents } from "../../src/apply/Events.vibe"
import { ci, eventFiles, eventsVariable, notReplayed } from "../../src/contract/Inventory.vibe"
import { files } from "../../src/generate/Files.vibe"
import { workflowPath } from "../../src/generate/Render.ts"
import { planSteps, type StepTarget } from "../../src/generate/Steps.vibe"
import { readWorkflow } from "../../src/inventory/GithubActions.vibe"
import { read } from "../../src/inventory/Read.vibe"
import { commit, git, head, remove, temporary } from "../cli/repo.ts"

const made: Array<string> = []
afterAll(() => made.forEach(remove))

const workflow = `
on: [push, pull_request, merge_group]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: echo "$GITHUB_EVENT_NAME $GITHUB_SHA $BASE $HEAD"
        env:
          BASE: \${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.event.before }}
          HEAD: \${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha || github.event.after }}
      - if: github.event_name == 'push' && github.ref == 'refs/heads/main'
        run: exit 41
      - if: github.event_name == 'pull_request' && github.base_ref == 'main'
        run: echo "checked \${{ github.event.pull_request.head.sha }}"
`

const run = (root: string, targets: ReadonlyArray<StepTarget>, given: Record<string, string>) =>
  targets.map((target) => {
    // Only the variables the generated target declares can reach its shell.
    const names = [...target.inheritEnv, ...target.runEnv]
    const result = spawnSync("bash", ["-c", target.script], {
      cwd: root,
      env: {
        HOME: root,
        PATH: process.env["PATH"],
        ...Object.fromEntries(names.map((name) => [name, given[name]])),
        ...(given[eventsVariable] ? { [eventsVariable]: given[eventsVariable], GITHUB_SHA: given["GITHUB_SHA"] } : {}),
        ...target.env
      },
      encoding: "utf8"
    })
    return [result.status, (result.stdout + result.stderr).trim()]
  })

it("keeps a failing push-only check and reads the real payload SHAs without using the checkout's parent", async () => {
  const root = temporary("apply-events")
  made.push(root)
  git(root, "init", "--quiet", "--initial-branch=main")
  commit(root, "before", { ".github/workflows/ci.yml": workflow })
  const before = head(root)
  commit(root, "one", { "one.txt": "a" })
  const parent = head(root)
  commit(root, "two", { "two.txt": "b" })
  const sha = head(root)

  const replay = await Effect.runPromise(Effect.provide(read(root), NodeServices.layer))
  expect(replay.jobs[0]?.steps.map((step) => step.command)).toEqual([
    "echo \"$GITHUB_EVENT_NAME $GITHUB_SHA $BASE $HEAD\"",
    "echo \"checked ${{ github.event.pull_request.head.sha }}\""
  ])
  expect(replay.jobs[0]?.unsupported.map((entry) => entry.feature)).toContain("condition-false")

  const applied = await Effect.runPromise(
    read(root).pipe(Effect.provideService(WorkflowEvents, { applied: true }), Effect.provide(NodeServices.layer))
  )
  expect(notReplayed(applied)).toEqual([])
  const inventory = ci(applied)
  const plan = planSteps(inventory)
  if (Result.isFailure(plan)) throw new Error(plan.failure.message)
  const { targets } = plan.success
  expect(targets).toHaveLength(3)
  const generated = Effect.runSync(files(inventory))
  const output = parse(generated.find((file) => file.path === workflowPath)!.content) as {
    readonly on: ReadonlyArray<string>
    readonly jobs: { readonly ci: { readonly steps: ReadonlyArray<{ env?: Record<string, string> }> } }
  }
  expect(output.on).toEqual(["merge_group", "pull_request", "push"])
  const env = output.jobs.ci.steps.find((step) => step.env?.["SMITHERS_CI_PR_HEAD"] !== undefined)?.env
  expect(env).toMatchObject({
    SMITHERS_CI_PR_HEAD: "${{ github.event.pull_request.head.sha }}",
    SMITHERS_CI_PR_BASE: "${{ github.event.pull_request.base.sha }}",
    SMITHERS_CI_PUSH_BEFORE: "${{ github.event.before }}",
    SMITHERS_CI_PUSH_AFTER: "${{ github.event.after }}",
    SMITHERS_CI_GROUP_BASE: "${{ github.event.merge_group.base_sha }}",
    SMITHERS_CI_GROUP_HEAD: "${{ github.event.merge_group.head_sha }}"
  })
  expect(env).not.toHaveProperty("SMITHERS_CI_DEFAULT_BRANCH")
  expect(targets[1]?.inheritEnv).toContain("GITHUB_EVENT_NAME")
  expect(targets[1]?.inheritEnv).not.toContain("SMITHERS_CI_PR_HEAD")
  const skipped = [0, "smithers-ci: not run, its condition is false"]
  expect(run(root, targets, {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_SHA: sha,
    GITHUB_BASE_REF: "main",
    GITHUB_REF: "refs/pull/42/merge",
    SMITHERS_CI_PR_BASE: before,
    SMITHERS_CI_PR_HEAD: parent
  })).toEqual([[0, `pull_request ${sha} ${before} ${parent}`], skipped, [0, `checked ${parent}`]])
  expect(run(root, targets.slice(0, 2), {
    GITHUB_EVENT_NAME: "push",
    GITHUB_SHA: sha,
    GITHUB_REF: "refs/heads/main",
    SMITHERS_CI_PUSH_BEFORE: before,
    SMITHERS_CI_PUSH_AFTER: sha
  })).toEqual([[0, `push ${sha} ${before} ${sha}`], [41, ""]])
  expect(run(root, targets, {
    GITHUB_EVENT_NAME: "merge_group",
    GITHUB_SHA: sha,
    SMITHERS_CI_GROUP_BASE: before,
    SMITHERS_CI_GROUP_HEAD: sha
  })).toEqual([[0, `merge_group ${sha} ${before} ${sha}`], skipped, skipped])
})

it("refuses unsupported payload conditions, alternate checkouts and attempts to override event values", () => {
  const { jobs } = readWorkflow(
    "ci.yml",
    `
on: [push, pull_request]
jobs:
  review:
    steps:
      - if: github.event.pull_request.draft
        run: exit 42
  checkout:
    steps:
      - uses: actions/checkout@v4
        with:
          ref: \${{ github.event.pull_request.head.sha }}
  shadow:
    steps:
      - run: echo invalid
        env:
          SMITHERS_CI_PUSH_BEFORE: pretend
  shadow_sha:
    steps:
      - if: github.sha != 'pretend'
        run: exit 41
        env:
          GITHUB_SHA: pretend
  shadow_run:
    env:
      GITHUB_RUN_ID: "0"
    steps:
      - if: github.run_id != '0'
        run: exit 41
  dynamic_version:
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ github.event_name == 'push' && '20' || '18' }}
      - run: node --version
  tool:
    steps:
      - if: github.event_name == 'push'
        uses: actions/setup-node@v4
  conditional_checkout:
    steps:
      - if: github.event_name == 'push'
        uses: actions/checkout@v4
      - run: git status
  conditional:
    if: github.event_name == 'push'
    steps:
      - run: exit 1
`,
    { applied: true }
  )
  const inventory = { version: 1 as const, commit: "a", repository: "test", toolchains: [], jobs }
  expect(ci(inventory).jobs).toEqual([])
  expect(notReplayed(inventory).map(({ reasons }) => reasons[0]?.feature)).toEqual([
    "condition",
    "checkout",
    "runner-variable",
    "runner-variable",
    "runner-variable",
    "expression",
    "condition",
    "condition",
    "condition"
  ])
})

it("a push-only workflow never runs on a pull request added by another workflow", () => {
  const root = temporary("apply-push-only")
  made.push(root)
  const parsed = readWorkflow("ci.yml", "on: push\njobs:\n  test:\n    steps: [{run: exit 41}]", { applied: true })
  const plan = planSteps(ci({ version: 1, commit: "a", repository: "test", ...parsed }))
  if (Result.isFailure(plan)) throw new Error(plan.failure.message)
  expect(run(root, plan.success.targets, { GITHUB_EVENT_NAME: "pull_request" })).toEqual([[0, ""]])
  expect(run(root, plan.success.targets, { GITHUB_EVENT_NAME: "push", GITHUB_SHA: "a" })).toEqual([[41, ""]])
})

it("runs a nested reusable workflow only on its caller's event, with the live payload and checkout SHA", async () => {
  const root = temporary("apply-nested-events")
  made.push(root)
  git(root, "init", "--quiet", "--initial-branch=main")
  commit(root, "caller and two reusable workflows", {
    ".github/workflows/ci.yml": "on: push\njobs:\n  check:\n    uses: ./.github/workflows/outer.yml",
    ".github/workflows/outer.yml": "on: workflow_call\njobs:\n  outer:\n    uses: ./.github/workflows/inner.yml",
    ".github/workflows/inner.yml": `
on: workflow_call
jobs:
  inner:
    runs-on: ubuntu-latest
    steps:
      - run: |
          echo "\${{ github.event_name }} \${{ github.sha }} \${{ github.event.repository.default_branch }}"
          exit 42
`,
    ".github/workflows/other.yml":
      "on: pull_request\njobs:\n  other:\n    runs-on: ubuntu-latest\n    steps: [{run: exit 43}]"
  })
  const inventory = await Effect.runPromise(
    read(root).pipe(Effect.provideService(WorkflowEvents, { applied: true }), Effect.provide(NodeServices.layer))
  )
  expect(notReplayed(inventory)).toEqual([])
  const plan = planSteps(ci(inventory))
  if (Result.isFailure(plan)) throw new Error(plan.failure.message)
  expect(plan.success.triggers).toEqual(["pull_request", "push"])
  const nested = plan.success.targets.filter((target) => target.job === "ci.yml:check/outer/inner")
  const sha = head(root)
  expect(run(root, nested, { GITHUB_EVENT_NAME: "pull_request", GITHUB_SHA: sha })).toEqual([[0, ""]])
  expect(run(root, nested, {
    GITHUB_EVENT_NAME: "push",
    GITHUB_SHA: sha,
    SMITHERS_CI_DEFAULT_BRANCH: "trunk"
  })).toEqual([[42, `push ${sha} trunk`]])
})

it("keeps a declared offline check portable unless a live event field affects its verdict", () => {
  const jobs = (condition: string) => {
    const parsed = readWorkflow(
      "ci.yml",
      `
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: grep ok src/file
        if: ${condition}
        env:
          SMITHERS_CI_PORTABLE: "true"
          SMITHERS_COBUILD_OFFLINE: "true"
          SMITHERS_CI_INPUTS: "src/**"
`,
      { applied: true }
    )
    const inventory = ci({ version: 1, commit: "a", repository: "test", ...parsed })
    const generated = Effect.runSync(files(inventory))
    return (parse(generated.find((file) => file.path === workflowPath)!.content) as { jobs: object }).jobs
  }
  expect(jobs("true")).toHaveProperty("plan")
  expect(jobs("github.event_name == 'push'")).not.toHaveProperty("plan")
  expect(jobs("github.event.before != ''")).not.toHaveProperty("plan")
})

it("declines a workflow when a generated trigger would miss an event, including in called jobs", () => {
  const source = (on: string) =>
    `on: ${on}
jobs:
  test:
    runs-on: ubuntu-latest
    steps: [{run: exit 41}]
  reusable:
    uses: ./.github/workflows/reusable.yml
`
  const read = () => "on: workflow_call\njobs:\n  nested:\n    runs-on: ubuntu-latest\n    steps: [{run: exit 42}]"
  const inventory = (on: string, applied: boolean) => ({
    version: 1 as const,
    commit: "a",
    repository: "test",
    ...readWorkflow("ci.yml", source(on), { applied, read })
  })
  for (
    const [on, reason] of [
      ["{pull_request: {types: [ready_for_review]}}", "ready_for_review"],
      ["{push: null, pull_request: {types: [opened, labeled]}}", "labeled"],
      ["{pull_request: {types: closed}}", "closed"],
      ["{pull_request: {types: [opened, 42]}}", "a value that is not text"],
      ["[push, pull_request_target]", "pull_request_target"],
      ["{push: null, schedule: [{cron: '0 0 * * *'}]}", "schedule"],
      ["{push: null, workflow_dispatch: {inputs: {target: {required: true}}}}", "workflow_dispatch"]
    ] as const
  ) {
    const applied = inventory(on, true)
    expect(ci(applied).jobs, on).toEqual([])
    expect(notReplayed(applied).map(({ job }) => job)).toEqual([
      "ci.yml:test",
      "ci.yml:reusable",
      "ci.yml:reusable/nested"
    ])
    for (const { reasons } of notReplayed(applied)) {
      expect(reasons).toContainEqual({ feature: "condition", detail: expect.stringContaining(reason) })
    }
    expect(notReplayed(inventory(on, false))).toEqual([])
  }
  const supported = inventory(
    "{push: {branches: [main]}, pull_request: {types: [opened, synchronize, reopened]}, merge_group: {types: [checks_requested]}, workflow_dispatch: null}",
    true
  )
  expect(notReplayed(supported)).toEqual([])
  expect(ci(supported).jobs.map(({ id }) => id)).toContain("ci.yml:reusable/nested")
})

const update = (trigger: string) => `
on:
  pull_request: ${trigger}
env:
  ACTIVITY: \${{ github.event.action }}
jobs:
  lint:
    if: github.event.action != 'closed'
    runs-on: ubuntu-latest
    env:
      PNPM_CONFIG_TRUST_LOCKFILE: "false"
    steps:
      - if: github.event.action == 'synchronize'
        run: |
          echo "$GITHUB_EVENT_NAME $ACTIVITY $PNPM_CONFIG_TRUST_LOCKFILE"
          basename "$GITHUB_EVENT_PATH"
          node -p 'JSON.parse(require("node:fs").readFileSync(process.env.GITHUB_EVENT_PATH)).action'
  cleanup:
    if: github.event.action == 'closed'
    runs-on: ubuntu-latest
    steps: [{run: exit 43}]
  write:
    permissions: {contents: write}
    runs-on: ubuntu-latest
    steps: [{run: exit 44}]
`

it("replays an explicitly admitted pull request update in expressions and both event files", async () => {
  const root = temporary("replay-update")
  made.push(root)
  git(root, "init", "--quiet", "--initial-branch=main")
  commit(root, "base", { "one": "a" })
  const parent = head(root)
  commit(root, "head", {
    ".github/workflows/update.yml": update("{types: [opened, synchronize, reopened, closed]}"),
    ".github/workflows/closed.yml": update("{types: [closed]}")
  })
  const replay = await Effect.runPromise(Effect.provide(read(root), NodeServices.layer))
  const selected = ci(replay)
  expect(selected.jobs.map((job) => job.id)).toEqual(["update.yml:lint"])
  const plan = planSteps(selected)
  if (Result.isFailure(plan)) throw new Error(plan.failure.message)
  expect(plan.success.targets).toHaveLength(1)
  const directory = temporary("event-files")
  made.push(directory)
  for (const [file, text] of eventFiles(replay.events ?? {}, head(root), parent)) {
    writeFileSync(join(directory, file), text)
  }
  expect(JSON.parse(replay.events?.["pull_request"] ?? "")).not.toHaveProperty("action")
  const expected = (file: string) => [[0, `pull_request synchronize false\n${file}\nsynchronize`]]
  expect(run(root, plan.success.targets, {})).toEqual(expected("event.json"))
  expect(run(root, plan.success.targets, { GITHUB_SHA: head(root), [eventsVariable]: directory })).toEqual(
    expected("pull_request_synchronize.json")
  )
})

it.each([
  "null",
  "{types: [closed]}",
  "{types: []}",
  "{types: [synchronize, 42]}",
  "{types: [opened]}",
  "{types: [synchronize], branches: [other]}"
])(
  "leaves the PR action unknown without an explicit update trigger %s",
  (trigger) => {
    const parsed = readWorkflow("ci.yml", update(trigger), { defaultBranch: "main" })
    expect(ci({ version: 1, commit: "a", repository: "test", ...parsed }).jobs).toEqual([])
  }
)

it("leaves the live PR action unresolved when updates are admitted", () => {
  const parsed = readWorkflow(
    "ci.yml",
    `
on: {pull_request: {types: [synchronize]}}
jobs:
  lint:
    if: github.event.action != 'closed'
    runs-on: ubuntu-latest
    steps: [{run: echo lint}]
`,
    { applied: true }
  )
  const inventory = { version: 1 as const, commit: "a", repository: "test", ...parsed }
  expect(ci(inventory).jobs).toEqual([])
  expect(notReplayed(inventory)[0]?.reasons).toContainEqual({
    feature: "condition",
    detail: expect.stringContaining("github.event.action")
  })
})

it("passes the caller's activity into reusable workflows and leaves old and new PR head SHAs unknown", () => {
  const parsed = readWorkflow(
    "ci.yml",
    `
on: {pull_request: {types: [synchronize]}}
jobs:
  test:
    uses: ./.github/workflows/called.yml
`,
    {
      read: () => `
on: workflow_call
jobs:
  lint:
    if: github.event.action == 'synchronize'
    runs-on: ubuntu-latest
    steps: [{run: echo lint}]
  previous:
    if: github.event.before == null
    runs-on: ubuntu-latest
    steps: [{run: exit 1}]
  current:
    if: github.event.after == null
    runs-on: ubuntu-latest
    steps: [{run: exit 1}]
`
    }
  )
  const inventory = { version: 1 as const, commit: "a", repository: "test", ...parsed }
  expect(ci(inventory).jobs.map((job) => job.id)).toContain("ci.yml:test/lint")
  // The caller depends on all three child jobs, so it cannot be replayed in full.
  expect(notReplayed(inventory).map(({ job }) => job)).toEqual([
    "ci.yml:test",
    "ci.yml:test/previous",
    "ci.yml:test/current"
  ])
})
