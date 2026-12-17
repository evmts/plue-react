/**
 * Generated workflow integration for opt-in cooperative builds (`SMITHERS_COBUILD` ->
 * `SMITHERS_COBUILD_CONTEXT`) and optional skipping of redundant `actions/cache` archive
 * transfers on persistent, remote-backed, trusted runners (`SMITHERS_SKIP_ACTIONS_CACHE`).
 */
import * as Effect from "effect/Effect"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { parseDocument } from "yaml"
import type { Ci, Inventory as InventoryDocument, Job, Step } from "../src/contract/Inventory.vibe"
import type { GenerateOptions } from "../src/contract/Parts.vibe"
import { files } from "../src/generate/index.vibe"
import {
  actionsCacheCondition,
  cacheAction,
  cacheNamespace,
  cobuildContext,
  cobuildVariable,
  skipActionsCacheVariable,
  stateDirectory,
  workflowPath,
  workspacePath
} from "../src/generate/Render.ts"
import * as Yaml from "../src/generate/Yaml.vibe"
import { contextNames, evaluate, toText, truthy, value, whole } from "../src/inventory/Expression.ts"
import { bin, commit, remove, spawn, workspace } from "./cli/repo.ts"

const step = (id: string, command: string, extra: Partial<Step> = {}): Step => ({
  id,
  command,
  cwd: "",
  env: {},
  secrets: [],
  ...extra
})

const job = (id: string, steps: ReadonlyArray<Step>, extra: Partial<Job> = {}): Job => ({
  id,
  source: "github-actions",
  file: ".github/workflows/ci.yml",
  name: id,
  needs: [],
  triggers: ["push", "pull_request"],
  matrix: [],
  steps,
  unsupported: [],
  ...extra
})

const inventory = (jobs: ReadonlyArray<Job>, extra: Partial<InventoryDocument> = {}): Ci =>
  ({
    version: 1,
    repository: "example/repo",
    commit: "0000000000000000000000000000000000000003",
    toolchains: [],
    jobs,
    ...extra
  }) as unknown as Ci

interface WorkflowStep {
  readonly name?: string
  readonly if?: string
  readonly uses?: string
  readonly run?: string
  readonly env?: Readonly<Record<string, string>>
  readonly with?: Readonly<Record<string, unknown>>
}

const workflowOf = (document: Ci, options?: GenerateOptions): string =>
  Effect.runSync(files(document, options)).find((file) => file.path === workflowPath)?.content ?? ""

interface Publisher {
  readonly if: string
  readonly needs: string
  readonly environment: string
  readonly steps: ReadonlyArray<WorkflowStep>
  readonly strategy: {
    readonly matrix: { readonly include: ReadonlyArray<{ readonly os: string; readonly targets?: string }> }
  }
}
const publisherOf = (workflow: string): Publisher =>
  (parseDocument(workflow).toJS() as { jobs: { "cache-publish": Publisher } }).jobs["cache-publish"]

const stepsOf = (workflow: string): ReadonlyArray<WorkflowStep> =>
  (parseDocument(workflow).toJS() as {
    readonly jobs: { readonly ci: { readonly steps: ReadonlyArray<WorkflowStep> } }
  }).jobs.ci.steps

interface RunContext {
  readonly publish?: string
  readonly cobuild?: string | null | undefined
  readonly skipActionsCache?: string | null | undefined
  readonly cacheUrl?: string | null | undefined
  readonly writeToken?: string | null | undefined
  readonly readToken?: string | null | undefined
  readonly event?: string | undefined
  readonly refType?: string | undefined
  readonly refName?: string | undefined
  readonly defaultBranch?: string | null | undefined
  readonly repository?: string | undefined
  readonly runId?: string | undefined
  readonly runAttempt?: string | undefined
  readonly prNumber?: number | undefined
  readonly runnerEnvironment?: "github-hosted" | "self-hosted" | undefined
  readonly allowSecrets?: boolean | undefined
}

const scopeOf = (context: RunContext) => {
  const github = value({
    event_name: context.event ?? "push",
    ref_type: context.refType ?? "branch",
    ref_name: context.refName ?? "main",
    repository: context.repository ?? "example/repo",
    run_id: context.runId ?? "987654321",
    run_attempt: context.runAttempt ?? "1",
    event: {
      repository: { default_branch: context.defaultBranch === undefined ? "main" : context.defaultBranch },
      ...(context.prNumber === undefined ? {} : { pull_request: { number: context.prNumber } })
    }
  })
  const vars = value({
    SMITHERS_CACHE_PUBLISH: context.publish ?? "example/repo",
    ...(context.cobuild === undefined ? {} : { [cobuildVariable]: context.cobuild }),
    ...(context.skipActionsCache === undefined ? {} : { [skipActionsCacheVariable]: context.skipActionsCache }),
    ...(context.cacheUrl === undefined ? {} : { SMITHERS_CACHE_URL: context.cacheUrl })
  })
  const runner = value({
    environment: context.runnerEnvironment ?? "github-hosted"
  })
  const secrets = context.allowSecrets === false
    ? undefined
    : value({
      ...(context.writeToken === undefined ? {} : { SMITHERS_CACHE_WRITE_TOKEN: context.writeToken }),
      ...(context.readToken === undefined ? {} : { SMITHERS_CACHE_READ_TOKEN: context.readToken })
    })
  return {
    context: (name: string) => ({ github, vars, runner, ...(secrets === undefined ? {} : { secrets }) })[name]
  }
}

const evalExpr = (expression: string, context: RunContext, bare = false): string | boolean => {
  const inner = whole(expression, bare)
  expect(inner, expression).toBeDefined()
  const result = evaluate(inner as string, scopeOf(context))
  expect(result.kind, `${expression}: ${result.kind === "problem" ? result.why : result.kind}`).toBe("ok")
  if (result.kind !== "ok" || result.residual.kind !== "literal") {
    throw new Error(`expected literal result for ${expression}`)
  }
  return typeof result.residual.value === "boolean" ? result.residual.value : toText(result.residual.value)
}

const evalBool = (expression: string, context: RunContext, bare = false): boolean => {
  const inner = whole(expression, bare)
  expect(inner, expression).toBeDefined()
  const result = evaluate(inner as string, scopeOf(context))
  expect(result.kind, `${expression}: ${result.kind === "problem" ? result.why : result.kind}`).toBe("ok")
  if (result.kind !== "ok" || result.residual.kind !== "literal") {
    throw new Error(`expected literal result for ${expression}`)
  }
  return truthy(result.residual.value)
}

const offline = { SMITHERS_COBUILD_OFFLINE: "true" }

const basic = inventory([job("test", [step("test:1", "npm test", { inputs: ["src/**"], from: "test:1" })])])

describe("offline checks in a generated workspace", () => {
  const declaration = (document: Ci) =>
    Effect.runSync(files(document)).find((file) => file.path === workspacePath)?.content ?? ""

  it("closes the network only for explicitly marked declared-input checks", () => {
    const inputs = ["input.txt"]
    const source = "grep -q source input.txt"
    const text = declaration(inventory([
      job("open", [step("open:1", source, { inputs })]),
      job("off", [step("off:1", source, { inputs, env: { SMITHERS_COBUILD_OFFLINE: "false" } })]),
      job("closed", [step("closed:1", source, { inputs, env: offline })]),
      job("observed", [step("observed:1", source, { env: offline })]),
      job("keeps", [step("keeps:1", "echo {smthrs:cache-directory}", { inputs, env: offline })]),
      job("two", [
        step("two:1", "cp input.txt copy.txt", { inputs, outputs: ["copy.txt"], env: offline }),
        step("two:2", source, { inputs })
      ]),
      job("machine", [step("machine:1", source, { inputs, env: offline })], {
        kept: [{ uses: "codecov/codecov-action@v4", after: "machine:1" }]
      })
    ]))
    const target = (id: string) => text.split(" / " + id + "\n")[1]?.split("\n})")[0]
    expect(target("closed:1")).toContain("sandbox: { network: false }")
    for (const id of ["open:1", "off:1", "two:2"]) {
      expect(target(id), id).toContain("sandbox: { network: true }")
    }
    for (const id of ["observed:1", "keeps:1", "machine:1", "two:1"]) {
      expect(target(id), id).toContain("sandbox: \"none\"")
    }
    expect(target("observed:1")).toContain("observe:")
    expect(target("machine:1")).toContain("machine:")
    for (const id of ["keeps:1", "two:1"]) expect(target(id), id).toContain("cache: false")
  })

  it("retains the step opt-in when apply splits a real workspace workflow", async () => {
    const root = workspace()
    try {
      const file = ".github/workflows/ci.yml"
      const source = readFileSync(join(root, file), "utf8")
      commit(root, "mark the two offline checks", {
        [file]: source + "        env:\n          SMITHERS_COBUILD_OFFLINE: \"true\"\n"
      })
      const result = await spawn(bin, ["apply"], root)
      expect(result.code, result.stderr).toBe(0)
      const text = readFileSync(join(root, workspacePath), "utf8")
      expect(text.match(/sandbox: \{ network: false \}/g)).toHaveLength(2)
    } finally {
      remove(root)
    }
  }, 180_000)
})

describe("opt-in cooperative builds in the generated workflow", () => {
  const envOf = (options?: GenerateOptions, document: Ci = basic): Readonly<Record<string, string>> => {
    const run = publisherOf(workflowOf(document, options)).steps.find((entry) => entry.run?.includes("smthrs ci"))
    return run?.env ?? {}
  }

  it("omits an oversized optional publisher and still verifies the full selection", () => {
    // Exceed the 20,000-character selection budget while keeping each job label valid.
    const jobs = Array.from({ length: 240 }, (_, index) => {
      const name = `check-${index}-${"a".repeat(92)}`
      return job(name, [step(`${name}:1`, `echo ${index}`, { inputs: ["src/**"] })])
    })
    const small = workflowOf(inventory(jobs.slice(0, 2)))
    expect(publisherOf(small).steps.some((entry) => entry.run?.includes("check-1-"))).toBe(true)
    const workflow = workflowOf(inventory(jobs))
    expect(publisherOf(workflow)).toBeUndefined()
    expect(stepsOf(workflow).some((entry) => entry.run?.includes("smthrs ci '//...'"))).toBe(true)
  })

  it("keeps lazy archive handling on the CLI interpreter when a project selects Node 18", () => {
    const doc = inventory(
      [job("test", [step("test:1", "node check.js", { env: { SMITHERS_CI_LAZY_ARCHIVES: "true" } })])],
      { toolchains: [{ name: "node", source: ".nvmrc", version: "18" }] }
    )
    const helpers = stepsOf(workflowOf(doc)).filter((entry) => entry.run?.includes("SMITHERS_ARCHIVES"))
    expect(helpers).toHaveLength(3)
    for (const helper of helpers) expect(helper.run).toContain("\"$RUNNER_TEMP/smithers-cli/node\" --input-type=module")
  })

  it("keeps the writer in a protected, explicitly enabled Linux job after verification", () => {
    const document = inventory([
      ...basic.jobs.map((job) => ({ ...job, runsOn: "ubuntu-latest" })),
      job("unconfined", [step("unconfined:1", "make check")]),
      job("dependent", [step("dependent:1", "npm test", { inputs: ["src/**"] })], { needs: ["unconfined"] }),
      job("mac", [step("mac:1", "npm test", { inputs: ["mac/**"] })], { runsOn: "macos-latest" })
    ])
    for (const configured of [false, true]) {
      const workflow = workflowOf(document, configured ? { cache: "https://cache.example.com" } : undefined)
      const publisher = publisherOf(workflow)
      expect(publisher).toMatchObject({ needs: "ci", environment: "cache-publish" })
      const readers = JSON.stringify(stepsOf(workflow))
      expect(readers).toContain("secrets.SMITHERS_CACHE_READ_TOKEN")
      expect(readers).not.toMatch(/secrets.SMITHERS_CACHE_(WRITE_)?TOKEN/)
      expect(publisher.steps.some((step) => step.uses?.startsWith("actions/cache"))).toBe(false)
      const holders = publisher.steps.filter((step) => JSON.stringify(step).includes("secrets."))
      expect(holders).toHaveLength(1)
      const [writer] = holders
      expect(writer?.if).toBe("runner.os == 'Linux'")
      expect(writer?.run).toContain("smthrs ci '//:test-1' --cache-dir")
      expect(writer?.env?.["SMITHERS_CACHE_NAMESPACE"]).toBeUndefined()
      const token = writer?.env?.["SMITHERS_CACHE_TOKEN"] as string
      const context = { cacheUrl: "https://cache.example.com", writeToken: "writer", readToken: "reader" }
      expect(evalBool(publisher.if, context)).toBe(true)
      expect(evalBool(publisher.if, { cacheUrl: "" })).toBe(configured)
      expect(evalExpr(token, context)).toBe("writer")
      expect(evalExpr(token, { ...context, writeToken: "" })).toBe("")
      for (
        const override of [
          { publish: "" },
          { publish: "true" },
          { repository: "other/repo" },
          { refName: "feature" },
          { refType: "tag" },
          { defaultBranch: "" },
          { event: "pull_request" },
          { event: "workflow_dispatch" },
          { event: "schedule" },
          { event: "pull_request_target" }
        ]
      ) expect(evalBool(publisher.if, { ...context, ...override })).toBe(false)
    }
  })

  it("omits a publisher with no independent Linux checks on push", () => {
    for (
      const document of [
        inventory([job("unit", [step("unit:1", "npm test")])]),
        inventory([job("mac", [step("mac:1", "npm test", { inputs: ["src/**"] })], { runsOn: "macos-latest" })]),
        inventory([job("pr", [step("pr:1", "npm test", { inputs: ["src/**"] })], { triggers: ["pull_request"] })])
      ]
    ) expect(publisherOf(workflowOf(document))).toBeUndefined()
  })

  it("stays disabled by default and requires SMITHERS_COBUILD=true", () => {
    for (const options of [undefined, { cache: "https://cache.example.com" }]) {
      const expr = envOf(options)["SMITHERS_COBUILD_CONTEXT"] as string
      expect(expr).toBe(cobuildContext(options?.cache))
      for (const flag of [undefined, null, "", "false", "0", "1", "yes"]) {
        expect(
          evalExpr(expr, {
            cobuild: flag,
            cacheUrl: "https://cache.example.com",
            writeToken: "write-canary-secret"
          }),
          `flag=${String(flag)}`
        ).toBe("")
      }
      for (const truthyFlag of ["true", "TRUE", "True"]) {
        expect(
          evalExpr(expr, {
            cobuild: truthyFlag,
            cacheUrl: "https://cache.example.com",
            writeToken: "write-canary-secret"
          }),
          `flag=${truthyFlag}`
        ).toBe("github:example/repo:987654321:1")
      }
    }
  })

  it("joins identical work across trusted default-branch commits only on explicit opt-in", () => {
    const expr = envOf()["SMITHERS_COBUILD_DOMAIN"]!
    const opted = { cobuild: "commits", cacheUrl: "https://cache.example.com", writeToken: "write-canary" }
    const first = evalExpr(expr, opted)
    expect(first).toBe("github:example/repo:branch:main")
    expect(evalExpr(expr, { ...opted, runId: "9999", runAttempt: "2" })).toBe(first)
    expect(evalExpr(expr, { ...opted, repository: "other/project" })).not.toBe(first)
    for (
      const overrides of [
        { cobuild: "true" },
        { cobuild: "" },
        { cacheUrl: "" },
        { writeToken: "" },
        { refName: "feature" },
        { refType: "tag" },
        { event: "pull_request" },
        { defaultBranch: "" }
      ]
    ) expect(evalExpr(expr, { ...opted, ...overrides })).toBe("")
  })

  it("requires a configured shared cache URL and write token, and never exposes secret values", () => {
    const writeCanary = "w-secret-canary-do-not-expose"
    const readCanary = "r-secret-canary-do-not-expose"

    // Without --cache, SMITHERS_CACHE_URL variable is required alongside SMITHERS_CACHE_TOKEN.
    const plainExpr = envOf()["SMITHERS_COBUILD_CONTEXT"] as string
    expect(evalExpr(plainExpr, { cobuild: "true", writeToken: writeCanary })).toBe("")
    expect(evalExpr(plainExpr, { cobuild: "true", cacheUrl: "", writeToken: writeCanary })).toBe("")
    expect(
      evalExpr(plainExpr, { cobuild: "true", cacheUrl: "https://cache.example.com", readToken: readCanary })
    ).toBe("")
    expect(
      evalExpr(plainExpr, {
        cobuild: "true",
        cacheUrl: "https://cache.example.com",
        writeToken: "",
        readToken: readCanary
      })
    ).toBe("")
    const plainEnabled = String(
      evalExpr(plainExpr, {
        cobuild: "true",
        cacheUrl: "https://cache.example.com",
        writeToken: writeCanary,
        readToken: readCanary
      })
    )
    expect(plainEnabled).toBe("github:example/repo:987654321:1")
    expect(plainEnabled).not.toContain(writeCanary)
    expect(plainEnabled).not.toContain(readCanary)

    // With --cache baked in, the URL fallback already exists, while the write token secret is still required.
    const cachedExpr = envOf({ cache: "https://cache.example.com" })["SMITHERS_COBUILD_CONTEXT"] as string
    expect(evalExpr(cachedExpr, { cobuild: "true", readToken: readCanary })).toBe("")
    expect(evalExpr(cachedExpr, { cobuild: "true", writeToken: "", readToken: readCanary })).toBe("")
    expect(evalExpr(cachedExpr, { cobuild: "true", writeToken: writeCanary })).toBe("github:example/repo:987654321:1")
  })

  it("activates only on trusted default-branch pushes and keeps read-only PRs unmodified", () => {
    const writeCanary = "write-secret-canary"
    const readCanary = "read-secret-canary"
    const env = envOf({ cache: "https://cache.example.com" })
    const cobuildExpr = env["SMITHERS_COBUILD_CONTEXT"] as string
    const verification = stepsOf(workflowOf(basic)).find((step) => step.run?.includes("smthrs ci"))?.env
    const tokenExpr = verification?.["SMITHERS_CACHE_TOKEN"] as string
    const namespaceExpr = verification?.["SMITHERS_CACHE_NAMESPACE"] as string

    const base: RunContext = {
      cobuild: "true",
      cacheUrl: "https://cache.example.com",
      writeToken: writeCanary,
      readToken: readCanary,
      event: "push",
      refType: "branch",
      refName: "main",
      defaultBranch: "main"
    }
    expect(evalExpr(cobuildExpr, base)).toBe("github:example/repo:987654321:1")

    const untrusted: ReadonlyArray<readonly [string, Partial<RunContext>]> = [
      ["pull_request", { event: "pull_request", refName: "42/merge", prNumber: 42 }],
      ["pull_request with ref_name main", { event: "pull_request", refName: "main", prNumber: 42 }],
      ["pull_request_target", { event: "pull_request_target", refName: "main" }],
      ["workflow_dispatch on default branch", { event: "workflow_dispatch", refName: "main" }],
      ["schedule on default branch", { event: "schedule", refName: "main" }],
      ["merge_group", { event: "merge_group", refName: "main" }],
      ["push to feature branch", { event: "push", refName: "feat/cobuild" }],
      ["push to tag named after default branch", { event: "push", refType: "tag", refName: "main" }],
      ["push with empty default_branch", { event: "push", refName: "", defaultBranch: "" }],
      ["push with null default_branch", { event: "push", refName: "", defaultBranch: null }]
    ]
    for (const [label, override] of untrusted) {
      const result = String(evalExpr(cobuildExpr, { ...base, ...override }))
      expect(result, label).toBe("")
      expect(result).not.toContain(writeCanary)
      expect(result).not.toContain(readCanary)
    }

    // Read-only PR posture is preserved: read token only (or empty when unset), PR namespace, no cobuild context.
    const prWithRead = { ...base, event: "pull_request", refName: "17/merge", prNumber: 17 }
    expect(evalExpr(tokenExpr, prWithRead)).toBe(readCanary)
    expect(evalExpr(namespaceExpr, prWithRead)).toBe("pr-17")
    expect(evalExpr(cobuildExpr, prWithRead)).toBe("")
    expect(cacheNamespace).toBe(namespaceExpr)

    const prWithoutRead = { ...prWithRead, readToken: "" }
    expect(evalExpr(tokenExpr, prWithoutRead)).toBe("")
    expect(evalExpr(cobuildExpr, prWithoutRead)).toBe("")
  })

  it("shares the same repo + run_id + run_attempt scope across parallel matrix legs and separates reruns", () => {
    const matrixDoc = inventory(
      [
        job(
          "ci.yml:test",
          [step("ci.yml:test:1", "node test.js", { inputs: ["src/**"], from: "ci.yml:test:1" })],
          {
            runsOn: "${{ matrix.os }}",
            matrix: [
              { os: "ubuntu-latest", node: "18" },
              { os: "ubuntu-latest", node: "20" },
              { os: "macos-latest", node: "20" }
            ]
          }
        )
      ],
      {
        toolchains: [{
          name: "node",
          source: ".github/workflows/ci.yml",
          version: "${{ matrix.node }}",
          job: "ci.yml:test"
        }]
      }
    )
    const workflow = workflowOf(matrixDoc, { cache: "https://cache.example.com" })
    const parsed = parseDocument(workflow).toJS() as {
      readonly jobs: {
        readonly ci: {
          readonly strategy: { readonly matrix: { readonly include: ReadonlyArray<Record<string, unknown>> } }
          readonly steps: ReadonlyArray<WorkflowStep>
        }
      }
    }
    expect(parsed.jobs.ci.strategy.matrix.include.length).toBeGreaterThanOrEqual(3)
    const publisher = publisherOf(workflow)
    const rows = publisher.strategy.matrix.include
    expect(rows.map(({ os }) => os)).toEqual(["ubuntu-latest", "ubuntu-latest"])
    expect(rows[0]?.targets).toContain("--18")
    expect(rows[1]?.targets).toContain("--20")
    const expr = publisher.steps.find((entry) => entry.run?.includes("smthrs ci"))?.env?.[
      "SMITHERS_COBUILD_CONTEXT"
    ] as string
    const names = contextNames(whole(expr) as string)
    expect(names).not.toContain("matrix")
    expect(names).not.toContain("runner")
    expect(expr).not.toContain("github.job")

    const attempt1 = evalExpr(expr, {
      cobuild: "true",
      writeToken: "w",
      repository: "smithersai/demo",
      runId: "555111222",
      runAttempt: "1"
    })
    const attempt2 = evalExpr(expr, {
      cobuild: "true",
      writeToken: "w",
      repository: "smithersai/demo",
      runId: "555111222",
      runAttempt: "2"
    })
    const otherRun = evalExpr(expr, {
      cobuild: "true",
      writeToken: "w",
      repository: "smithersai/demo",
      runId: "555111223",
      runAttempt: "1"
    })
    const otherRepo = evalExpr(expr, {
      cobuild: "true",
      writeToken: "w",
      repository: "other/demo",
      runId: "555111222",
      runAttempt: "1"
    })
    expect(attempt1).toBe("github:smithersai/demo:555111222:1")
    expect(attempt2).toBe("github:smithersai/demo:555111222:2")
    expect(otherRun).toBe("github:smithersai/demo:555111223:1")
    expect(otherRepo).toBe("github:other/demo:555111222:1")
    expect(new Set([attempt1, attempt2, otherRun, otherRepo]).size).toBe(4)
  })
})

describe("optional skipping of GitHub Actions archive transfers", () => {
  const cacheStepOf = (options?: GenerateOptions): WorkflowStep => {
    const found = stepsOf(workflowOf(basic, options)).find((entry) => entry.uses === cacheAction)
    if (found === undefined) throw new Error("expected actions/cache step")
    return found
  }

  it("keeps actions/cache running by default and never references secrets in step if:", () => {
    for (const options of [undefined, { cache: "https://cache.example.com" }]) {
      const workflow = workflowOf(basic, options)
      const steps = stepsOf(workflow)
      // GitHub Actions rejects `secrets` in step `if:` conditions.
      for (const entry of steps) {
        if (entry.if !== undefined) {
          expect(contextNames(whole(entry.if, true) ?? entry.if), entry.if).not.toContain("secrets")
        }
      }
      const cacheStep = cacheStepOf(options)
      expect(cacheStep.if).toBe(actionsCacheCondition(options?.cache))
      for (const flag of [undefined, null, "", "false", "0", "1", "no"]) {
        for (const runnerEnvironment of ["github-hosted", "self-hosted"] as const) {
          expect(
            evalBool(
              cacheStep.if as string,
              {
                skipActionsCache: flag,
                cacheUrl: "https://cache.example.com",
                runnerEnvironment,
                allowSecrets: false
              },
              true
            ),
            `flag=${String(flag)} env=${runnerEnvironment}`
          ).toBe(true)
        }
      }
    }
  })

  it("skips actions/cache only on persistent remote-backed runners during trusted default-branch pushes", () => {
    const plainIf = cacheStepOf().if as string
    const cachedIf = cacheStepOf({ cache: "https://cache.example.com" }).if as string

    // Opted in + persistent self-hosted runner + configured remote cache + trusted default-branch push -> skip (false).
    const trustedPersistent: RunContext = {
      skipActionsCache: "true",
      runnerEnvironment: "self-hosted",
      cacheUrl: "https://cache.example.com",
      event: "push",
      refType: "branch",
      refName: "main",
      defaultBranch: "main",
      allowSecrets: false
    }
    expect(evalBool(plainIf, trustedPersistent, true)).toBe(false)
    expect(evalBool(plainIf, { ...trustedPersistent, skipActionsCache: "TRUE" }, true)).toBe(false)
    // With --cache baked in, vars.SMITHERS_CACHE_URL does not need to be set separately.
    expect(evalBool(cachedIf, { ...trustedPersistent, cacheUrl: undefined }, true)).toBe(false)

    // Without a configured shared cache URL on a plain workflow, actions/cache still runs.
    expect(evalBool(plainIf, { ...trustedPersistent, cacheUrl: undefined }, true)).toBe(true)
    expect(evalBool(plainIf, { ...trustedPersistent, cacheUrl: "" }, true)).toBe(true)

    // Ephemeral GitHub-hosted runners always keep actions/cache.
    expect(evalBool(plainIf, { ...trustedPersistent, runnerEnvironment: "github-hosted" }, true)).toBe(true)
    expect(evalBool(cachedIf, { ...trustedPersistent, runnerEnvironment: "github-hosted" }, true)).toBe(true)

    // PRs and every non-default-branch or non-push trigger keep actions/cache unmodified.
    const mustKeep: ReadonlyArray<readonly [string, Partial<RunContext>]> = [
      ["pull_request", { event: "pull_request", refName: "9/merge", prNumber: 9 }],
      ["pull_request_target", { event: "pull_request_target", refName: "main" }],
      ["workflow_dispatch", { event: "workflow_dispatch", refName: "main" }],
      ["schedule", { event: "schedule", refName: "main" }],
      ["merge_group", { event: "merge_group", refName: "main" }],
      ["feature branch push", { event: "push", refName: "topic" }],
      ["tag named after default branch", { event: "push", refType: "tag", refName: "main" }],
      ["empty default_branch", { event: "push", refName: "", defaultBranch: "" }],
      ["null default_branch", { event: "push", refName: "", defaultBranch: null }]
    ]
    for (const [label, override] of mustKeep) {
      expect(evalBool(plainIf, { ...trustedPersistent, ...override }, true), `plain ${label}`).toBe(true)
      expect(evalBool(cachedIf, { ...trustedPersistent, ...override }, true), `cached ${label}`).toBe(true)
    }
  })

  it("keeps --cache-dir isolated per job and preserves PR read-only guarantees when both opt-ins are enabled", () => {
    const workflow = workflowOf(basic, { cache: "https://cache.example.com" })
    for (const version of ["1.2", "1.1"] as const) {
      expect(parseDocument(workflow, { version }).errors).toEqual([])
    }
    expect(workflow.split("\n").every((line) => line.length <= Yaml.width && line.trimEnd() === line)).toBe(true)
    const steps = stepsOf(workflow)
    const runStep = steps.find((entry) => entry.run?.includes("smthrs ci")) as WorkflowStep
    expect(runStep.run).toContain(`--cache-dir "${stateDirectory}"`)

    // Simultaneous opt-in on a self-hosted runner: PR still gets read-only token, PR namespace, no cobuild, and keeps actions/cache.
    const prOnSelfHosted: RunContext = {
      cobuild: "true",
      skipActionsCache: "true",
      runnerEnvironment: "self-hosted",
      cacheUrl: "https://cache.example.com",
      writeToken: "write-token-secret",
      readToken: "read-token-secret",
      event: "pull_request",
      refType: "branch",
      refName: "7/merge",
      defaultBranch: "main",
      prNumber: 7
    }
    const cacheStep = steps.find((entry) => entry.uses === cacheAction) as WorkflowStep
    expect(evalBool(cacheStep.if as string, prOnSelfHosted, true)).toBe(true)
    expect(evalExpr(runStep.env?.["SMITHERS_CACHE_TOKEN"] as string, prOnSelfHosted)).toBe("read-token-secret")
    expect(evalExpr(runStep.env?.["SMITHERS_CACHE_TOKEN"] as string, { ...prOnSelfHosted, readToken: "" })).toBe("")
    expect(evalExpr(runStep.env?.["SMITHERS_CACHE_NAMESPACE"] as string, prOnSelfHosted)).toBe("pr-7")
    expect(runStep.env?.["SMITHERS_COBUILD_CONTEXT"]).toBe("")
    expect(runStep.env?.["SMITHERS_COBUILD_DOMAIN"]).toBe("")
  })
})

// The link from the generated workflow to the program it starts: the variables its run step sets, with the values
// GitHub gives them, handed to this checkout's `smthrs` in place of the published one. No shared cache is named, so
// the run asks no server and the leases are files under `--cache-dir`.
describe.skipIf(
  // A step that names its inputs runs only where they can be held to it: seatbelt on macOS, bubblewrap on Linux.
  process.platform !== "darwin" && spawnSync("bwrap", ["--version"]).status !== 0
)("the cooperative build variable under the real smthrs", () => {
  const cli = fileURLToPath(new URL("../../smithers/bin/smithers.mjs", import.meta.url))
  const slow = 600_000
  const generate = (env: Step["env"]) =>
    Effect.runSync(files(inventory([
      job("test", [step("test:1", "grep -q source input.txt", { inputs: ["input.txt"], from: "test:1", env })])
    ])))
  const generated = generate(offline)
  const steps = stepsOf(generated.find((file) => file.path === workflowPath)?.content ?? "")
  const publisher = publisherOf(generated.find((file) => file.path === workflowPath)?.content ?? "")
  const runStep = publisher.steps.find((entry) => entry.run?.includes("smthrs ci")) as WorkflowStep
  const optedIn: RunContext = {
    cobuild: "true",
    cacheUrl: "https://cache.example.com",
    writeToken: "write-token-canary",
    readToken: "read-token-canary"
  }
  // What the run step's `env:` gives the program for a run, less the shared cache's own URL and token.
  const variablesOf = (context: RunContext): Record<string, string> => ({
    SMITHERS_COBUILD_CONTEXT: String(evalExpr(runStep.env?.["SMITHERS_COBUILD_CONTEXT"] as string, context)),
    SMITHERS_COBUILD_DOMAIN: String(evalExpr(runStep.env?.["SMITHERS_COBUILD_DOMAIN"] as string, context))
  })
  const made: Array<string> = []
  /** A git repository holding the unmodified generated files. */
  const repository = (declarations: typeof generated): string => {
    const root = mkdtempSync(join(tmpdir(), "smithers-ci-cobuild-"))
    made.push(root)
    expect(spawnSync("git", ["init", "-q", "."], { cwd: root }).status).toBe(0)
    const all = [["input.txt", "source\n"] as const, ...declarations.map((file) => [file.path, file.content] as const)]
    for (const [path, content] of all) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), content)
    }
    return root
  }
  /** The workflow's own command, from a cold `--cache-dir`, and whether the run took a lease there. */
  const run = (root: string, name: string, variables: Record<string, string>) => {
    const state = `${root}.${name}`
    made.push(state)
    mkdirSync(state)
    const {
      SMITHERS_CACHE_URL: _url,
      SMITHERS_CACHE_TOKEN: _token,
      SMITHERS_CACHE_NAMESPACE: _namespace,
      SMITHERS_COBUILD_CONTEXT: _context,
      SMITHERS_COBUILD_DOMAIN: _domain,
      ...ambient
    } = process.env
    const result = spawnSync(process.execPath, [cli, "ci", "//...", "--cache-dir", state], {
      cwd: root,
      encoding: "utf8",
      env: { ...ambient, ...variables }
    })
    const leases = join(state, "cobuild")
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      leased: existsSync(leases) && readdirSync(leases, { recursive: true }).length > 0
    }
  }
  type Ran = ReturnType<typeof run>
  let unset: Ran
  let malformed: Ran
  let written: Ran

  beforeAll(() => {
    const control = repository(generated)
    unset = run(control, "unset", variablesOf({ ...optedIn, cobuild: undefined }))
    malformed = run(control, "malformed", { SMITHERS_COBUILD_CONTEXT: "github:example/repo\u0001:1:1" })
    written = run(repository(generate({})), "written", variablesOf(optedIn))
  }, slow)

  afterAll(() => {
    for (const path of made) rmSync(path, { recursive: true, force: true })
  })

  it("starts the program the workflow starts, with the variables its run step sets", () => {
    expect(runStep.run).toContain(`/.bin/smthrs ci '//:test-1' --cache-dir "`)
    expect(runStep.run?.endsWith(` --cache-dir "${stateDirectory}"`)).toBe(true)
    expect(generated.some((file) => file.content.includes("sandbox: { network: false }"))).toBe(true)
    expect(variablesOf(optedIn)).toEqual({
      SMITHERS_COBUILD_CONTEXT: "github:example/repo:987654321:1",
      SMITHERS_COBUILD_DOMAIN: ""
    })
    expect(variablesOf({ ...optedIn, cobuild: undefined })).toEqual({
      SMITHERS_COBUILD_CONTEXT: "",
      SMITHERS_COBUILD_DOMAIN: ""
    })
  })

  it("changes nothing for a repository that leaves SMITHERS_COBUILD unset", () => {
    expect(variablesOf({ ...optedIn, cobuild: "commits" })).toEqual({
      SMITHERS_COBUILD_CONTEXT: "",
      SMITHERS_COBUILD_DOMAIN: "github:example/repo:branch:main"
    })
    expect(unset.output).not.toContain("SMITHERS_COBUILD_CONTEXT")
    expect(unset).toMatchObject({ status: 0, leased: false })
  })

  it("takes a lease on a real offline npm check from apply on a trusted default-branch push", async () => {
    // npm reads both manifests. The fixture's package b depends on a, so its declared inputs include both.
    // Use the physical path for the sibling cache: seatbelt sees /private/var on macOS.
    const root = realpathSync(workspace())
    made.push(root)
    const file = ".github/workflows/ci.yml"
    const source = readFileSync(join(root, file), "utf8")
      .replace("--workspaces", "--workspace=b")
      .replace("ubuntu-latest", process.platform === "darwin" ? "macos-latest" : "ubuntu-latest")
    commit(root, "offline check", { [file]: source + "        env:\n          SMITHERS_COBUILD_OFFLINE: \"true\"\n" })
    const result = await spawn(bin, ["apply"], root)
    expect(result.code, result.stderr).toBe(0)
    const closed = run(root, "closed", variablesOf(optedIn))
    expect(closed.output).not.toContain("SMITHERS_COBUILD_CONTEXT")
    expect(closed, closed.output.slice(-700)).toMatchObject({ status: 0, leased: true })
  }, slow)

  it("reports a malformed context by name and runs without a lease", () => {
    expect(malformed.output).toContain("invalid SMITHERS_COBUILD_CONTEXT")
    expect(malformed.output).toContain("cobuild disabled")
    expect(malformed).toMatchObject({ status: 0, leased: false })
  })

  it("keeps a run's leases out of the archive the next run restores", () => {
    const archived = String(steps.find((entry) => entry.uses === cacheAction)?.with?.["path"]).trim().split("\n")
    expect(archived.map((path) => path.slice(stateDirectory.length + 1))).toEqual([
      "cache",
      "cas",
      "kept",
      "node-compile-cache"
    ])
  })

  it("leaves unmarked checks online and out of coordination even with the repository variable set", () => {
    expect(written.output).not.toContain("SMITHERS_COBUILD_CONTEXT")
    expect(written).toMatchObject({ status: 0, leased: false })
  })
})
