/**
 * The generated CI workflow: what a PACKAGE.ts file may declare, and what the
 * generator renders from it.
 *
 * The load-bearing assertion in this file is the first one. Every other test
 * here checks that the render is correct; that one checks that there is no way
 * to declare a command at all, which is the property the whole module exists
 * for.
 */
import * as Schema from "effect/Schema"
import { spawnSync } from "node:child_process"
import * as Fs from "node:fs/promises"
import { tmpdir } from "node:os"
import * as NodePath from "node:path"
import { describe, expect, it } from "vitest"
import * as Yaml from "yaml"
import * as CiToolchain from "../src/CiToolchain.ts"
import {
  actionlintImages,
  actions,
  artifactSteps,
  Attrs,
  balanceShards,
  Gate,
  GithubCiGen,
  independentGate,
  InvalidSelection,
  Job,
  MatrixRow,
  missingGates,
  render,
  renderStep,
  satisfiesGate,
  stepCommand,
  TargetStep,
  toolchainSteps
} from "../src/GithubCiGen.ts"
import { parseWorkflow as parseStrictWorkflow } from "../src/GithubWorkflow.ts"
import * as Input from "../src/Input.ts"
import * as RustToolchain from "../src/RustToolchain.ts"
import { Secret } from "../src/Secret.ts"
import * as Target from "../src/Target.ts"
import * as Verb from "../src/Verb.ts"
import { plannedCalls } from "./plan.ts"
import { packageManager, runtime } from "./toolchain.ts"

/** Most focused fixtures omit trigger prose; supply the smallest real trigger. */
const parseWorkflow = (source: string): ReturnType<typeof parseStrictWorkflow> =>
  parseStrictWorkflow(/^on\s*:/m.test(source) ? source : `on: workflow_dispatch\n${source}`)

const node = CiToolchain.Node({ runtime, release: "26.15.1" })
const bareNode = CiToolchain.Node({ runtime, release: "26.15.1", cachePackageStore: false })
const rust = CiToolchain.Rust({ toolchain: RustToolchain.Pinned({}) })

describe("measured CI shards", () => {
  const targets = [9, 8, 7, 6, 5, 4].map((durationMs, index) => ({ pattern: `//p${index}`, durationMs }))

  it("covers each selection once, balances work and is independent of input order", () => {
    const shards = balanceShards(targets, 3)
    expect(shards.map((shard) => shard.durationMs)).toEqual([13, 13, 13])
    expect(shards.flatMap((shard) => shard.patterns).sort()).toEqual(targets.map((target) => target.pattern))
    expect(balanceShards([...targets].reverse(), 3)).toEqual(shards)
    expect(balanceShards([{ pattern: "//b", durationMs: 1 }, { pattern: "//a", durationMs: 1 }], 2))
      .toEqual([{ patterns: ["//a"], durationMs: 1 }, { patterns: ["//b"], durationMs: 1 }])
    expect(balanceShards(targets, 1)[0]!.durationMs).toBe(39)
  })

  it("rejects empty shards, invalid counts, duplicate selections and invalid measurements", () => {
    expect(() => balanceShards(targets, 0)).toThrow(InvalidSelection)
    for (const count of [0, -1, 1.5, 7, NaN, Infinity]) {
      expect(() => balanceShards(targets, count)).toThrow(/shard count/)
    }
    expect(() => balanceShards([], 1)).toThrow(/shard count/)
    expect(() => balanceShards([...targets, targets[0]!], 3)).toThrow(/duplicate shard selection/)
    expect(() => balanceShards([{ pattern: "shell; command", durationMs: 1 }], 1)).toThrow(/invalid.*selection/)
    for (const durationMs of [0, -1, NaN, Infinity]) {
      expect(() => balanceShards([{ pattern: "//p", durationMs }], 1)).toThrow(/finite and positive/)
    }
  })

  it("renders a shard as one plan and retains policy, results and structural gates", () => {
    const step = { verb: Verb.Ci, pattern: "//a", additionalPatterns: ["//b:test", "//c/..."], parallelism: 2 }
    const attrs = attrsOf({ ...goldenAttrs, knownRed: ".github/ci-known-red.json", results: true })
    expect(stepCommand(attrs, step)).toBe(
      `pnpm exec smthrs ci '//a' '//b:test' '//c/...' --jobs 2 --known-red '.github/ci-known-red.json' --results-file "$RUNNER_TEMP/smthrs-results/$GITHUB_ACTION.json" --verbose`
    )
    expect(satisfiesGate(step, { name: "b", verb: Verb.Test, pattern: "//b:test" })).toBe(true)
    const withStep = (selection: typeof step) =>
      attrsOf({
        ...goldenAttrs,
        gates: [],
        jobs: [{ ...goldenAttrs.jobs[0]!, steps: [selection] }]
      })
    expect(() => render(withStep(step))).not.toThrow()
    expect(() => render(withStep({ ...step, additionalPatterns: ["//a"] }))).toThrow(/repeats a step selection/)
    expect(() => render(withStep({ ...step, additionalPatterns: ["//b; command"] }))).toThrow(/not a target pattern/)
    expect(() => render(withStep({ ...step, additionalPatterns: [] }))).not.toThrow()
  })
})

describe("CI concurrency", () => {
  it("keeps one run in flight per branch, the newest commit next, and cancels superseded PR runs", () => {
    const workflow = render(goldenAttrs)
    // A commit-keyed group (#2071) queued a run per push faster than runners
    // drained them, so no main run completed for hours (#2085). A ref-keyed
    // group holds one running and one pending run; each push replaces the
    // pending one, and only PR runs cancel the one in progress.
    expect(workflow).toContain(
      "concurrency:\n  group: ci-${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.ref }}\n  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n"
    )
    expect(workflow).not.toContain("github.sha)")
    expect(render({ ...goldenAttrs, cancelInProgress: false })).toContain("cancel-in-progress: false")
  })

  it("defaults to ref concurrency and renders explicit ref identically", () => {
    expect(render({ ...goldenAttrs, concurrency: "ref" })).toBe(render(goldenAttrs))
  })

  it("isolates commit concurrency by workflow, event, ref, and sha without cancellation", () => {
    for (const cancelInProgress of [true, false]) {
      const source = render({ ...goldenAttrs, concurrency: "commit", cancelInProgress })
      parseWorkflow(source)
      const workflow = Yaml.parse(source) as { concurrency: { group: string; "cancel-in-progress": boolean } }
      const group = workflow.concurrency.group
      expect(group).toBeDefined()
      for (const context of ["github.workflow", "github.event_name", "github.ref", "github.sha"]) {
        expect(group).toContain(context)
      }
      expect(workflow.concurrency["cancel-in-progress"]).toBe(false)
      expect(group).not.toContain("github.event.pull_request.number")
      expect(group).not.toBe((Yaml.parse(render(goldenAttrs)) as { concurrency: { group: string } }).concurrency.group)
    }
  })

  it("rejects unsupported concurrency through the schema and direct renderer", () => {
    for (const concurrency of ["branch", "", "sha", 42]) {
      expect(() => attrsOf({ ...goldenAttrs, concurrency })).toThrow()
      expect(() => render({ ...goldenAttrs, concurrency } as never)).toThrow(/concurrency must be ref or commit/)
    }
  })
})

describe("CI token permissions", () => {
  it("grants every job read-only repository contents and nothing more", () => {
    const workflow = render(goldenAttrs)
    // Without a permissions block every job gets the repository's default
    // token, which may write; no generated job writes through it.
    expect(workflow).toContain("\npermissions:\n  contents: read\njobs:\n")
    expect(workflow.match(/^\s*permissions:/gm)).toEqual(["permissions:"])
    expect(workflow).not.toMatch(/:\s*write\b|id-token/)
  })
})

describe("independent gate steps", () => {
  it("runs every gate after a red one, but never after failed setup", () => {
    const workflow = parseWorkflow(render(goldenAttrs))
    const isGate = (step: { readonly run?: string | undefined }): boolean => step.run?.includes(" smthrs ") === true
    for (const job of workflow.jobs) {
      const first = job.steps.findIndex(isGate)
      const gates = job.steps.filter(isGate)
      // A red `//packages/...` step must not hide a later drift gate (#2071),
      // and `!cancelled()` alone would also run the gates over a failed install.
      expect(gates.map((step) => step.condition)).toEqual(gates.map(() => independentGate))
      // The setup step the gates read is the last step before them, and runs
      // under the implicit success(), so any earlier setup failure skips it.
      expect(job.steps[first - 1]).toMatchObject({ id: "setup", condition: undefined })
      expect(job.steps.filter((step) => step.id === "setup")).toHaveLength(1)
      expect(job.steps.slice(0, first).map((step) => step.condition))
        .toEqual(job.steps.slice(0, first).map(() => undefined))
    }
    expect(workflow.jobs.find((job) => job.id === "test")!.steps.filter(isGate).length).toBeGreaterThan(1)
  })
})

describe("CiToolchain.Needs", () => {
  it("prepares the pinned dprint after the frozen install only when requested", () => {
    const stepsFor = (toolchain: CiToolchain.Toolchain) =>
      toolchainSteps(goldenAttrs, { ...goldenAttrs.jobs[0]!, toolchain })
    const setup = stepsFor(CiToolchain.Needs({ dprintCwd: "packages/tools" }))
    const install = setup.findIndex((step) => step.run?.includes("install --frozen-lockfile"))
    expect(install).toBeGreaterThanOrEqual(0)
    expect(setup[install + 1]).toMatchObject({
      name: "Prepare dprint executable",
      shell: "bash",
      run: "cd 'packages/tools' && ./node_modules/.bin/dprint --version"
    })
    expect(stepsFor(CiToolchain.Needs()).some((step) => step.run?.includes("dprint"))).toBe(false)
    expect(() => CiToolchain.Needs({ dprintCwd: "../outside" })).toThrow()
  })

  it("installs the declared uv release before backend targets without a cargo fallback", () => {
    const toolchain = CiToolchain.Needs({ uv: { release: "0.8.22" } })
    expect(toolchain.uv).toEqual({ release: "0.8.22" })
    const steps = toolchainSteps(goldenAttrs, { ...goldenAttrs.jobs[0]!, toolchain })
    expect(steps.find((step) => step.name === "Install uv")).toEqual({
      name: "Install uv",
      uses: actions.installTool,
      with: { tool: "uv@0.8.22", fallback: "none" }
    })
    expect(() => Schema.decodeUnknownSync(CiToolchain.Toolchain)({ ...toolchain, uv: { release: "unqualified" } }))
      .toThrow()
  })

  it("defaults to no runtime setup and preserves an explicit ripgrep pin", () => {
    expect(CiToolchain.Needs()).toMatchObject({ install: true, runtimes: [], submodules: false })
    const ripgrep = CiToolchain.Ripgrep({ release: "14.1.1" })
    expect(CiToolchain.Needs({ ripgrep }).ripgrep).toEqual(ripgrep)
  })

  it.skipIf(process.platform === "win32").each(["Linux", "Darwin", "MINGW64_NT-10.0", "MSYS_NT-10.0"])(
    "installs declared native tools outside the checkout and exports their absolute paths on %s",
    async (platform) => {
      const root = await Fs.mkdtemp(NodePath.join(tmpdir(), "ci native tools "))
      try {
        const bin = NodePath.join(root, "bin")
        const runnerTemp = NodePath.join(root, "runner temp")
        await Fs.mkdir(bin)
        await Fs.mkdir(runnerTemp)
        await Fs.writeFile(NodePath.join(root, "env"), "")
        await Fs.writeFile(NodePath.join(bin, "uname"), `#!/bin/sh\nprintf '%s\\n' '${platform}'\n`, { mode: 0o755 })
        await Fs.writeFile(
          NodePath.join(bin, "cygpath"),
          "#!/bin/sh\nprintf '%s\\n' \"$*\" > cygpath-args\nprintf 'C:/native helper/native-helper.exe\\n'\n",
          { mode: 0o755 }
        )
        await Fs.writeFile(NodePath.join(bin, "rustup"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> rustup-args\n", {
          mode: 0o755
        })
        await Fs.writeFile(
          NodePath.join(bin, "cargo"),
          "#!/bin/sh\nprintf '%s\\n' \"$*\" >> cargo-args\nmkdir -p target/debug\nprintf '#!/bin/sh\\nexit 0\\n' > target/debug/native-helper\ncp target/debug/native-helper target/debug/native-helper.exe\n",
          { mode: 0o755 }
        )
        const job = {
          ...goldenAttrs.jobs[0]!,
          toolchain: CiToolchain.Needs({
            cargoBinaries: [{
              package: "native-package",
              binary: "native-helper",
              toolchain: "1.98.0",
              environment: "NATIVE_HELPER",
              platforms: ["linux", "darwin", "win32"]
            }]
          })
        }
        const step = toolchainSteps(goldenAttrs, job).find((step) => step.name === "Install native native-helper")!
        const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-e", "-c", step.run!], {
          cwd: root,
          env: {
            // Use the system shell, bypassing runner-installed bash wrappers.
            // Only the declared shim search path belongs to this fixture.
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: runnerTemp,
            GITHUB_ENV: NodePath.join(root, "env")
          },
          encoding: "utf8"
        })
        expect(result.stderr).toBe("")
        expect(result.status).toBe(0)
        const windows = platform.startsWith("MINGW") || platform.startsWith("MSYS")
        const installed = NodePath.join(runnerTemp, `smithers-native/native-helper${windows ? ".exe" : ""}`)
        expect(await Fs.readFile(NodePath.join(root, "env"), "utf8")).toBe(
          `NATIVE_HELPER=${windows ? "C:/native helper/native-helper.exe" : installed}\n`
        )
        if (windows) expect(await Fs.readFile(NodePath.join(root, "cygpath-args"), "utf8")).toBe(`-w ${installed}\n`)
        expect(spawnSync(installed).status).toBe(0)
        expect(await Fs.readFile(NodePath.join(root, "rustup-args"), "utf8")).toBe(
          "toolchain install 1.98.0 --profile minimal\n"
        )
        expect(await Fs.readFile(NodePath.join(root, "cargo-args"), "utf8")).toBe(
          "+1.98.0 build --locked -p native-package --bin native-helper\n"
        )
      } finally {
        await Fs.rm(root, { recursive: true, force: true })
      }
    }
  )
})

/** Any `if:` other than the one every independent gate step carries. */
const otherCondition = new RegExp(`if: (?!${independentGate.replace(/[$()[\]{}|.*+?^\\]/g, "\\$&")}$)`, "m")

/** The golden pipeline `write` mode renders. */
const goldenAttrs = {
  packageManager,
  workflowName: "CI",
  pushBranches: ["main"],
  pullRequest: true,
  workflowDispatch: true,
  cancelInProgress: true,
  requiredJobs: [],
  gates: [
    { name: "workspace graph", verb: Verb.Test, pattern: "//packages/...", job: "test" },
    { name: "browser contract", verb: Verb.Test, pattern: "//scripts:browserContract", job: "browser" }
  ],
  jobs: [
    {
      id: "test",
      name: "workspace graph",
      runsOn: "ubuntu-latest",
      toolchain: CiToolchain.Needs({
        runtimes: [node],
        jj: CiToolchain.Jj({ release: "0.39.0" }),
        workflowLint: CiToolchain.Actionlint({ release: "1.7.11", workflows: [".github/workflows/ci.yml"] })
      }),
      steps: [
        { name: "Workspace targets", verb: Verb.Ci, pattern: "//packages/...", parallelism: 2 },
        { name: "Script gates", verb: Verb.Test, pattern: "//scripts/..." }
      ]
    },
    {
      id: "browser",
      runsOn: "ubuntu-latest",
      timeoutMinutes: 10,
      toolchain: CiToolchain.Needs({ runtimes: [node] }),
      steps: [{ name: "Browser bundle guard", verb: Verb.Test, pattern: "//scripts:browserContract" }]
    },
    {
      id: "rust",
      runsOn: "ubuntu-latest",
      continueOnError: false,
      toolchain: CiToolchain.Needs({ submodules: true, runtimes: [bareNode], rust }),
      steps: [{ name: "Cargo gates", verb: Verb.Lint, pattern: "//packages/smithers/flows/jj-wasm" }]
    }
  ],
  output: ".github/workflows/generated.yml",
  mode: "write" as const
}

const golden = `name: "CI"
on:
  push:
    branches: ["main"]
  pull_request:
  workflow_dispatch:
concurrency:
  group: ci-\${{ github.workflow }}-\${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}
permissions:
  contents: read
jobs:
  "test":
    name: "workspace graph"
    runs-on: "ubuntu-latest"
    steps:
      - uses: "${actions.checkout}"
        with:
          "persist-credentials": "false"
      - name: "Validate GitHub Actions workflows"
        uses: "${actionlintImages["1.7.11"]}"
        with:
          "args": ".github/workflows/ci.yml"
      - uses: "${actions.setupPnpm}"
      - uses: "${actions.setupNode}"
        with:
          "node-version": "26.15.1"
          "cache": "pnpm"
      - run: "pnpm install --frozen-lockfile --ignore-scripts"
      - name: "Install jj"
        uses: "${actions.installTool}"
        with:
          "tool": "jj-cli@0.39.0"
      - name: "Initialize colocated jj repository"
        id: setup
        run: "jj git init --colocate"
      - name: "Workspace targets"
        if: \${{ !cancelled() && steps.setup.conclusion == 'success' }}
        run: "pnpm exec smthrs ci '//packages/...' --jobs 2 --verbose"
      - name: "Script gates"
        if: \${{ !cancelled() && steps.setup.conclusion == 'success' }}
        run: "pnpm exec smthrs test '//scripts/...' --verbose"
  "browser":
    runs-on: "ubuntu-latest"
    timeout-minutes: 10
    steps:
      - uses: "${actions.checkout}"
        with:
          "persist-credentials": "false"
      - uses: "${actions.setupPnpm}"
      - uses: "${actions.setupNode}"
        with:
          "node-version": "26.15.1"
          "cache": "pnpm"
      - id: setup
        run: "pnpm install --frozen-lockfile --ignore-scripts"
      - name: "Browser bundle guard"
        if: \${{ !cancelled() && steps.setup.conclusion == 'success' }}
        run: "pnpm exec smthrs test '//scripts:browserContract' --verbose"
  "rust":
    runs-on: "ubuntu-latest"
    continue-on-error: false
    steps:
      - uses: "${actions.checkout}"
        with:
          "submodules": "recursive"
          "persist-credentials": "false"
      - uses: "${actions.setupPnpm}"
      - uses: "${actions.setupNode}"
        with:
          "node-version": "26.15.1"
      - run: "pnpm install --frozen-lockfile --ignore-scripts"
      - name: "Install pinned Rust toolchain"
        run: "rustup toolchain install"
      - id: setup
        uses: "${actions.rustCache}"
      - name: "Cargo gates"
        if: \${{ !cancelled() && steps.setup.conclusion == 'success' }}
        run: "pnpm exec smthrs lint '//packages/smithers/flows/jj-wasm' --verbose"
`

const attrsOf = (input: unknown): never => GithubCiGen(input as typeof goldenAttrs)[Target.TargetTypeId].attrs as never

/** The Effect AST node shapes the attrs are built from. Every other node is a leaf. */
interface AstNode {
  readonly _tag: string
  readonly literal?: unknown
  readonly propertySignatures?: ReadonlyArray<{ readonly name: PropertyKey; readonly type: AstNode }>
  readonly indexSignatures?: ReadonlyArray<{ readonly type: AstNode }>
  readonly elements?: ReadonlyArray<AstNode>
  readonly rest?: ReadonlyArray<AstNode>
  readonly types?: ReadonlyArray<AstNode>
  readonly thunk?: () => AstNode
}

/** The nodes one AST node contains. */
const children = (node: AstNode): ReadonlyArray<AstNode> => [
  ...(node.propertySignatures ?? []).map((property) => property.type),
  ...(node.indexSignatures ?? []).map((signature) => signature.type),
  ...(node.elements ?? []),
  ...(node.rest ?? []),
  ...(node.types ?? []),
  ...(node.thunk === undefined ? [] : [node.thunk()])
]

/**
 * Every field a schema declares, at any depth, as `[name, type]`.
 *
 * The walk starts at the AST rather than at the schema value: `Schema.Struct`
 * returns a callable, so a traversal that rejects everything whose `typeof` is
 * not `"object"` finds no field at all and makes the rule below vacuous.
 */
const fieldsOf = (schema: { readonly ast: unknown }): ReadonlyArray<readonly [string, AstNode]> => {
  const seen = new Set<AstNode>()
  const walk = (node: AstNode): ReadonlyArray<readonly [string, AstNode]> => {
    if (seen.has(node)) return []
    seen.add(node)
    return [
      ...(node.propertySignatures ?? []).map((property) => [String(property.name), property.type] as const),
      ...children(node).flatMap(walk)
    ]
  }
  return walk(schema.ast as AstNode)
}

/** Whether a type can hold a string at any depth, which is what a command needs. */
const holdsString = (node: AstNode, seen = new Set<AstNode>()): boolean => {
  if (seen.has(node)) return false
  seen.add(node)
  if (node._tag === "String") return true
  if (node._tag === "Literal") return typeof node.literal === "string"
  return children(node).some((child) => holdsString(child, seen))
}

describe("the declaration surface", () => {
  /**
   * Will's ruling, 2026-08-19: "We should never ever ever ever ever in a
   * PACKAGE.ts file hardcode bash commands like this to run node scripts or even
   * run node --test. It needs to be a real target."
   *
   * The rule is enforced by the schema, not by review. A step declares a verb
   * and a target pattern; there is no `run`, no `uses`, no `command`, no
   * `script`, and no `args` anywhere in the attrs, so a gate that is not a
   * target cannot reach the pipeline at all. Adding one back would fail here.
   */
  it("admits no free-form command anywhere in the attrs", () => {
    const declared = fieldsOf(Attrs)
    // A positive control first: the walk reaches the nested shapes, so an empty
    // result cannot make the rule below pass by finding nothing.
    expect(declared.map(([name]) => name)).toEqual(
      expect.arrayContaining(["jobs", "steps", "pattern", "verb", "toolchain", "gates"])
    )
    // And a command smuggled two levels down is found, not only a top-level one.
    expect(
      fieldsOf(Schema.Struct({ jobs: Schema.Array(Schema.Struct({ command: Schema.String })) }))
        .map(([name]) => name)
    ).toEqual(["jobs", "command"])
    const forbidden = [
      "run",
      "uses",
      "command",
      "commands",
      "script",
      "shell",
      "args",
      "argv",
      "install",
      "entrypoint"
    ]
    const suspects = declared.filter(([name]) => forbidden.includes(name))
    // `install` is a toolchain's "run the package manager" toggle, the one
    // command-shaped name in the tree, and a boolean cannot carry a script.
    expect(suspects.map(([name, type]) => [name, type._tag])).toEqual([["install", "Boolean"]])
    expect(suspects.filter(([, type]) => holdsString(type)).map(([name]) => name)).toEqual([])
    // The two things a step CAN say, and nothing else.
    expect(Object.keys(TargetStep.fields).sort()).toEqual([
      "additionalPatterns",
      "name",
      "parallelism",
      "pattern",
      "skipOtherHosts",
      "verb"
    ])
    // A gate is a target invocation too, not a command to match in the text.
    expect(Object.keys(Gate.fields).sort()).toEqual(["job", "name", "pattern", "verb"])
    // A job says what it requires and what it runs.
    expect(Object.keys(Job.fields).sort())
      .toEqual([
        "continueOnError",
        "id",
        "matrix",
        "matrixNameSuffix",
        "name",
        "publishesToCache",
        "rememberAttempts",
        "runsOn",
        "shardTimings",
        "shards",
        "steps",
        "timeoutMinutes",
        "toolchain"
      ])
  })

  it("refuses a step whose verb is not a CLI verb value", () => {
    expect(() =>
      GithubCiGen({
        ...goldenAttrs,
        gates: [],
        jobs: [{
          id: "test",
          runsOn: "ubuntu-latest",
          toolchain: CiToolchain.Needs({ runtimes: [node] }),
          steps: [{ verb: { name: "curl" }, pattern: "//..." }]
        }]
      } as never)
    ).toThrow()
  })

  it("keeps the review verb out of the ci aggregate while giving it a value", () => {
    // `review` is a verb a pipeline may declare and the aggregate `ci` never
    // plans. A model call needs a full-history checkout, a model binary, and a
    // credential, none of which the unattended `ci` verb has, so the reviews
    // are asked for by name or not at all.
    expect(Verb.Review).toEqual({ name: "review" })
    expect(Verb.kind(Verb.Review)).toBe("review")
    expect(Verb.command(Verb.Review)).toBe("review")
    expect(Verb.isVerb(Verb.Review)).toBe(true)
    expect(Verb.isPipelineVerb(Verb.Review)).toBe(true)
    expect(Verb.all).not.toContain(Verb.Review)
  })

  it("has no value for the manual run verb at all", () => {
    // `run` targets include watchers, development servers, and source-tree
    // scaffolds. The CLI exposes them for explicit use, not for generated CI,
    // so the module exports no value a PACKAGE.ts file could name.
    expect(Object.keys(Verb).filter((name) => name.toLowerCase() === "run")).toEqual([])
    expect(Verb.all.map(Verb.kind)).toEqual(["build", "test", "lint", "docs"])
    expect(Verb.isPipelineVerb({ name: "run" })).toBe(false)
    expect(Verb.isPipelineVerb(Verb.Ci)).toBe(true)
    expect(Verb.isVerb(Verb.Ci)).toBe(false)
  })
})

describe("renderStep", () => {
  it("closes a nameless block scalar before the field that follows it", () => {
    // A step with a `name` puts `run: |` in the middle of its fields, which
    // every current job does. A step without one puts it first, and the body
    // has to follow it there too: emitted last, the script would land under
    // `shell:` and YAML would read an empty `run` and a three-line `shell`.
    const lines = renderStep({ run: "a\nb", shell: "bash" }, "      ")
    expect(lines).toEqual(["      - run: |", "          a", "          b", "        shell: \"bash\""])
    const steps = parseWorkflow(["jobs:", "  probe:", "    runs-on: ubuntu-latest", "    steps:", ...lines].join("\n"))
      .jobs[0]!.steps
    expect(steps.map((step) => [step.run, step.shell])).toEqual([["a\nb", "bash"]])
  })

  it("refuses a step that declares nothing to run", () => {
    // Every field is optional on the rendered shape, so a caller can build a
    // step that names no action at all. YAML would accept the empty item and
    // the job would silently do nothing, so the renderer refuses it instead.
    expect(() => renderStep({}, "      ")).toThrow("a CI step must declare uses or run")
  })

  it("keeps a named multi-line script under its own key", () => {
    const lines = renderStep({ name: "Probe", run: "a\nb", shell: "bash" }, "      ")
    expect(lines).toEqual([
      "      - name: \"Probe\"",
      "        run: |",
      "          a",
      "          b",
      "        shell: \"bash\""
    ])
    const steps = parseWorkflow(["jobs:", "  probe:", "    runs-on: ubuntu-latest", "    steps:", ...lines].join("\n"))
      .jobs[0]!.steps
    expect(steps.map((step) => [step.name, step.run, step.shell])).toEqual([["Probe", "a\nb", "bash"]])
  })
})

describe("render", () => {
  it("matches the golden multi-job pipeline byte for byte", () => {
    expect(render(attrsOf(goldenAttrs))).toBe(golden)
  })

  it("renders output the workflow reader can read back", () => {
    const workflow = parseWorkflow(golden)
    expect(workflow.jobs.map((job) => job.id)).toEqual(["test", "browser", "rust"])
  })

  it("derives the install from the declared package manager, never from an attr", () => {
    expect(golden).toContain("      - run: \"pnpm install --frozen-lockfile --ignore-scripts\"\n")
    // Every job that runs a target installs first, because the workspace binary
    // is what runs the target.
    for (const job of parseWorkflow(golden).jobs) {
      const commands = job.steps.map((step) => step.run ?? step.uses ?? "")
      expect(commands.findIndex((command) => command.startsWith("pnpm install --frozen-lockfile")))
        .toBeLessThan(commands.findIndex((command) => command.startsWith("pnpm exec smthrs")))
    }
  })

  it("passes a declared known-red list to every target step, and none when undeclared", () => {
    expect(golden).not.toContain("--known-red")
    const rendered = render(attrsOf({ ...goldenAttrs, knownRed: ".github/ci-known-red.json" }))
    const steps = parseWorkflow(rendered).jobs.flatMap((job) => job.steps.map((step) => step.run ?? ""))
      .filter((command) => command.startsWith("pnpm exec smthrs"))
    expect(steps.length).toBeGreaterThan(1)
    for (const command of steps) {
      expect(command).toMatch(/ --known-red '\.github\/ci-known-red\.json' --verbose$/)
    }
  })

  it("writes per-step results files and uploads them per job, attempt and matrix leg only when declared", () => {
    expect(golden).not.toContain("--results-file")
    expect(golden).not.toContain("smthrs-results")
    const text = render(attrsOf({ ...goldenAttrs, results: true }))
    const workflow = parseWorkflow(text)
    for (const job of workflow.jobs) {
      const commands = job.steps.map((step) => step.run ?? "").filter((command) =>
        command.startsWith("pnpm exec smthrs")
      )
      for (const command of commands) {
        expect(command).toMatch(/ --results-file "\$RUNNER_TEMP\/smthrs-results\/\$GITHUB_ACTION\.json" --verbose$/)
      }
      expect(job.steps[0]!.name).toBe("Start smthrs results")
      expect(job.steps[0]!.condition).toBeUndefined()
      expect(job.steps[0]!.shell).toBe("bash")
      expect(job.steps[0]!.run).toContain(`'{"version":1,"results":[]}' > "$RUNNER_TEMP/smthrs-results/attempt.json"`)
      const upload = job.steps.at(-1)!
      expect(upload.name).toBe("Upload smthrs results")
      expect(upload.condition).toBe("always()")
      expect(upload.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/)
      // Non-matrix jobs get a literal 0: strategy.job-index is only defined under a matrix.
      expect(text).toMatch(
        new RegExp(
          `smthrs-results-${job.id}-(0|\\$\\{\\{ strategy\\.job-index \\}\\})-\\$\\{\\{ github\\.run_attempt \\}\\}`
        )
      )
    }
    expect(text).toContain("${{ runner.temp }}/smthrs-results")
  })

  it.each(["/etc/list.json", "../list.json", "ci/../list.json", "a list.json", "it's.json", "ci//list.json"])(
    "refuses the known-red path %s",
    (knownRed) => {
      expect(() => render(attrsOf({ ...goldenAttrs, knownRed }))).toThrow(/not a workspace-relative file path/)
    }
  )

  it("runs the workspace-pinned CLI the install put in the tree, never a fetched one", () => {
    expect(render(attrsOf(goldenAttrs))).not.toContain("dlx")
  })

  it("follows the declared package manager into its own workspace runner", () => {
    const bunRuntime = { name: "bun" as const, version: ">=1.4.0" as const, executable: "bun" }
    const rendered = render(attrsOf({
      ...goldenAttrs,
      packageManager: { name: "bun", version: ">=1.4.0", executable: "bun", runtime: bunRuntime }
    }))
    expect(rendered).toContain("      - run: \"bun install --frozen-lockfile --ignore-scripts\"\n")
    expect(rendered).toContain("        run: \"bun x --bun smthrs test '//scripts/...' --verbose\"\n")
    // Bun installs itself; a second manager-setup action would install the same
    // program twice.
    expect(rendered).not.toContain("pnpm/action-setup")
    expect(rendered).toContain(`      - uses: "${actions.setupNode}"
`)
    expect(rendered).not.toContain("\"cache\": \"pnpm\"")
    expect(rendered).not.toMatch(/^\s+cache:/m)
  })

  it("refuses to render a pipeline that drops a declared gate", () => {
    expect(() =>
      render(attrsOf({
        ...goldenAttrs,
        gates: [...goldenAttrs.gates, { name: "wasm reproducibility", verb: Verb.Test, pattern: "//crates/..." }]
      }))
    ).toThrow(/does not run wasm reproducibility/)
    // A gate pinned to the wrong job is not satisfied by the right invocation
    // in another job.
    expect(() =>
      render(attrsOf({
        ...goldenAttrs,
        gates: [{ name: "browser contract", verb: Verb.Test, pattern: "//scripts:browserContract", job: "rust" }]
      }))
    ).toThrow(/does not run browser contract/)
  })

  describe("gates require a job that can fail the pipeline", () => {
    const step = { verb: Verb.Docs, pattern: "//packages/..." }
    const toolchain = CiToolchain.Needs({ runtimes: [node] })
    const advisoryRunners = [
      { runsOn: "ubuntu-latest", continueOnError: true },
      { matrix: [{ os: "ubuntu-latest", advisory: true }, { os: "macos-latest", advisory: true }] }
    ]
    const blockingRunners = [
      { runsOn: "ubuntu-latest" },
      { runsOn: "ubuntu-latest", continueOnError: false },
      { matrix: [{ os: "ubuntu-latest", advisory: false }, { os: "macos-latest", advisory: true }] }
    ]

    it.each(advisoryRunners)("refuses a gate carried only by an advisory job: %j", (runner) => {
      for (const job of [undefined, "docs"]) {
        const gate = { name: "documentation parity", ...step, ...(job === undefined ? {} : { job }) }
        const attrs = attrsOf({
          ...goldenAttrs,
          requiredJobs: [],
          gates: [gate],
          jobs: [{ id: "docs", ...runner, toolchain, steps: [step] }]
        })
        expect(missingGates(attrs)).toEqual([gate])
        expect(() => render(attrs)).toThrow(/does not run documentation parity/)
      }
    })

    it.each(blockingRunners)("accepts a gate carried by a blocking job: %j", (runner) => {
      const gate = { name: "documentation parity", ...step }
      const jobs = [
        { id: "advisory", ...advisoryRunners[0], toolchain, steps: [step] },
        { id: "docs", ...runner, toolchain, steps: [step] }
      ]
      const config = { ...goldenAttrs, requiredJobs: [], gates: [gate], jobs }
      const attrs = attrsOf(config)
      expect(missingGates(attrs)).toEqual([])
      expect(render(attrs)).toContain("smthrs docs '//packages/...'")

      const pinned = attrsOf({ ...config, gates: [{ ...gate, job: "docs" }] })
      expect(missingGates(pinned)).toEqual([])
      expect(render(pinned)).toContain("smthrs docs '//packages/...'")

      const advisoryGate = { ...gate, job: "advisory" }
      const advisory = attrsOf({ ...config, gates: [advisoryGate] })
      expect(missingGates(advisory)).toEqual([advisoryGate])
      expect(() => render(advisory)).toThrow(/does not run documentation parity/)
    })
  })

  it("counts the aggregate verb as every verb it plans", () => {
    // `smthrs ci` over //packages/... satisfies a docs gate on the same pattern,
    // because the aggregate command plans the docs verb too.
    expect(
      render(attrsOf({
        ...goldenAttrs,
        gates: [{ name: "documentation parity", verb: Verb.Docs, pattern: "//packages/...", job: "test" }]
      }))
    ).toContain("pnpm exec smthrs ci '//packages/...'")
    // A wider pattern is a different claim and does not satisfy a narrower gate.
    expect(() =>
      render(attrsOf({
        ...goldenAttrs,
        gates: [{ name: "everything", verb: Verb.Test, pattern: "//..." }]
      }))
    ).toThrow(/does not run everything/)
  })

  it("refuses to render with no jobs declared", () => {
    expect(() => render(attrsOf({ ...goldenAttrs, jobs: [], gates: [] }))).toThrow(/at least one declared job/)
  })

  it("refuses to render an inert workflow with no trigger", () => {
    expect(() =>
      render(attrsOf({
        ...goldenAttrs,
        pushBranches: [],
        pullRequest: false,
        workflowDispatch: false
      }))
    ).toThrow(/at least one workflow trigger/)
  })

  it("renders each supported trigger independently", () => {
    const dispatch = render(attrsOf({
      ...goldenAttrs,
      pushBranches: [],
      pullRequest: false,
      workflowDispatch: true
    }))
    expect(dispatch).toContain("  workflow_dispatch:\n")
    expect(dispatch).not.toContain("  push:\n")
    expect(dispatch).not.toContain("  pull_request:\n")

    const push = render(attrsOf({
      ...goldenAttrs,
      pushBranches: ["main"],
      pullRequest: false,
      workflowDispatch: false
    }))
    expect(push).toContain("  push:\n")
    expect(push).not.toContain("  pull_request:\n")
    expect(push).not.toContain("  workflow_dispatch:\n")
  })

  it("omits disabled install, Rust cache, and jj colocation setup steps", () => {
    const attrs = attrsOf({
      ...goldenAttrs,
      gates: [],
      jobs: [{
        id: "test",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({
          install: false,
          rust: CiToolchain.Rust({ toolchain: RustToolchain.Pinned({}), cache: false }),
          jj: CiToolchain.Jj({ release: "0.39.0", colocate: false })
        }),
        steps: [{ verb: Verb.Test, pattern: "//..." }]
      }]
    }) as typeof goldenAttrs
    const steps = toolchainSteps(attrs, attrs.jobs[0]!)
    expect(steps.some((step) => step.run?.startsWith("pnpm install") === true)).toBe(false)
    expect(steps.some((step) => step.uses === actions.rustCache)).toBe(false)
    expect(steps.some((step) => step.run === "jj git init --colocate")).toBe(false)
  })

  it("shares one declared Rust cache with the native helper build", () => {
    const job = {
      ...goldenAttrs.jobs[0]!,
      toolchain: CiToolchain.Needs({
        rust,
        cargoBinaries: [{
          package: "native-package",
          binary: "native-helper",
          toolchain: "1.98.0",
          environment: "NATIVE_HELPER",
          platforms: ["linux"]
        }]
      })
    }
    const steps = toolchainSteps(goldenAttrs, job)
    const caches = steps.filter((step) => step.uses === actions.rustCache)
    expect(caches).toHaveLength(1)
    const helper = steps.find((step) => step.name === "Install native native-helper")!
    expect(steps.indexOf(caches[0]!)).toBeLessThan(steps.indexOf(helper))
    expect(helper.shell).toBe("bash")
    expect(helper.run).toContain("cargo +1.98.0 build --locked")
    expect(helper.run).toContain("'NATIVE_HELPER'")
  })

  it("refuses a job that runs targets without installing the workspace", () => {
    expect(() =>
      render(attrsOf({
        ...goldenAttrs,
        gates: [],
        jobs: [{
          id: "test",
          runsOn: "ubuntu-latest",
          toolchain: CiToolchain.Needs({ install: false, runtimes: [node] }),
          steps: [{ verb: Verb.Test, pattern: "//..." }]
        }]
      }))
    ).toThrow(/declares install: false/)
  })

  it("refuses to render a workflow missing a declared required job", () => {
    expect(() => render(attrsOf({ ...goldenAttrs, requiredJobs: ["test", "wasm-repro"] })))
      .toThrow(/missing required jobs: wasm-repro/)
  })

  it("refuses duplicate job ids rather than emitting a shadowed job", () => {
    expect(() => render(attrsOf({ ...goldenAttrs, jobs: [...goldenAttrs.jobs, goldenAttrs.jobs[2]!] })))
      .toThrow(/duplicate job id "rust"/)
  })

  it("refuses job shapes GitHub Actions rejects", () => {
    const withJobs = (jobs: unknown): never => attrsOf({ ...goldenAttrs, jobs, gates: [] })
    const toolchain = CiToolchain.Needs({ runtimes: [node] })
    const step = { verb: Verb.Test, pattern: "//..." }
    expect(() => render(withJobs([{ id: "test", runsOn: "ubuntu-latest", toolchain, steps: [] }])))
      .toThrow(/runs no targets/)
    expect(() => render(withJobs([{ id: "a b", runsOn: "ubuntu-latest", toolchain, steps: [step] }])))
      .toThrow(/is not a valid job id/)
  })

  it("refuses a timeout GitHub Actions does not run", () => {
    const withTimeout = (timeoutMinutes: number): unknown => ({
      ...goldenAttrs,
      gates: [],
      jobs: [{
        id: "test",
        runsOn: "ubuntu-latest",
        timeoutMinutes,
        toolchain: CiToolchain.Needs({ runtimes: [node] }),
        steps: [{ verb: Verb.Test, pattern: "//..." }]
      }]
    })
    // The schema rejects an out-of-range value at declaration time.
    for (const timeout of [0, -1, 361, 1440, 1.5]) {
      expect(() => GithubCiGen(withTimeout(timeout) as typeof goldenAttrs)).toThrow()
    }
    // `render` is exported, so it checks again rather than trusting its input.
    const constructed = attrsOf(withTimeout(10)) as unknown as Record<string, unknown>
    for (const timeout of [0, -1, 361, 1.5]) {
      expect(() =>
        render({
          ...constructed,
          jobs: [{
            id: "test",
            runsOn: "ubuntu-latest",
            timeoutMinutes: timeout,
            toolchain: CiToolchain.Needs({ runtimes: [node] }),
            steps: [{ verb: Verb.Test, pattern: "//..." }]
          }]
        } as never)
      ).toThrow(/timeout-minutes/)
    }
    // The boundaries themselves render.
    for (const timeout of [1, 360]) {
      expect(render(attrsOf(withTimeout(timeout)))).toContain(`    timeout-minutes: ${timeout}\n`)
    }
  })

  it("revalidates scalar text and CLI verbs at the exported render boundary", () => {
    const constructed = attrsOf({
      ...goldenAttrs,
      gates: [],
      jobs: [{
        id: "test",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({ runtimes: [node] }),
        steps: [{ verb: Verb.Test, pattern: "//..." }]
      }]
    }) as unknown as Record<string, unknown>
    expect(() => render({ ...constructed, workflowName: "CI\u0001broken" } as never)).toThrow(/control character/)
    expect(() =>
      render({
        ...constructed,
        jobs: [{
          id: "test",
          runsOn: "ubuntu-latest",
          toolchain: CiToolchain.Needs({ runtimes: [node] }),
          steps: [{ verb: "deploy", pattern: "//..." }]
        }]
      } as never)
    ).toThrow(/no CLI verb/)
  })

  it("refuses declared GitHub expressions in runners, names and branches", () => {
    const base = { ...goldenAttrs, gates: [] }
    const job = base.jobs[0]!
    for (const value of ["${{ inputs.runner }}", "CI ${{ github.actor }}", "${{unclosed"]) {
      const candidates = [
        { ...base, workflowName: value },
        { ...base, pushBranches: [value] },
        { ...base, jobs: [{ ...job, runsOn: value }] },
        { ...base, jobs: [{ ...job, name: value }] },
        { ...base, jobs: [{ ...job, steps: [{ ...job.steps[0]!, name: value }] }] }
      ]
      for (const attrs of candidates) expect(() => render(attrs), value).toThrow(/GitHub expression/)
    }
    const rendered = render({ ...base, workflowName: "CI $runner {{literal}}", pushBranches: ["feature/$literal"] })
    expect(rendered).toContain("name: \"CI $runner {{literal}}\"")
    expect(rendered).toContain("branches: [\"feature/$literal\"]")
    expect(rendered).toContain("group: ci-${{")
  })

  it("quotes values that would otherwise change the shape of the YAML", () => {
    const rendered = render(attrsOf({
      ...goldenAttrs,
      workflowName: "CI: main",
      pushBranches: ["main", "release: next"],
      jobs: goldenAttrs.jobs.map((job) => job.id !== "rust" ? job : { ...job, runsOn: "runner: linux" })
    }))
    expect(rendered).toContain("name: \"CI: main\"\n")
    expect(rendered).toContain("    branches: [\"main\", \"release: next\"]\n")
    expect(rendered).toContain("    runs-on: \"runner: linux\"\n")
    expect(parseWorkflow(rendered).name).toBe("CI: main")
    // A label set is a YAML sequence GitHub reads, so it is not quoted into one
    // nonexistent label.
    expect(
      render(attrsOf({
        ...goldenAttrs,
        jobs: goldenAttrs.jobs.map((job) => job.id !== "rust" ? job : { ...job, runsOn: "[self-hosted, linux]" })
      }))
    ).toContain("    runs-on: [\"self-hosted\", \"linux\"]\n")
  })

  it("keeps every declared string a YAML string", () => {
    const ambiguous = ["true", "false", "null", "yes", "no", "on", "off", "y", "n", "~", "NULL", "Off"]
    for (const value of ambiguous) {
      const rendered = render(attrsOf({ ...goldenAttrs, gates: [], workflowName: value }))
      expect({ value, line: rendered.split("\n")[0] }).toEqual({ value, line: `name: ${JSON.stringify(value)}` })
    }
    for (const value of ["22", "1.5", "1e5", "0x1A", "0777", "12:30", "2026-08-14", ".inf", "-1"]) {
      const rendered = render(attrsOf({
        ...goldenAttrs,
        gates: [],
        pushBranches: [value],
        jobs: goldenAttrs.jobs.map((job) => job.id !== "rust" ? job : { ...job, name: value })
      }))
      expect({ value, rendered: rendered.includes(`    branches: [${JSON.stringify(value)}]\n`) })
        .toEqual({ value, rendered: true })
      expect({ value, rendered: rendered.includes(`    name: ${JSON.stringify(value)}\n`) })
        .toEqual({ value, rendered: true })
    }
    // A runner that resolves to a boolean is a `runs-on` GitHub rejects, and a
    // reserved label inside a label SET drops silently out of the set.
    expect(
      render(attrsOf({
        ...goldenAttrs,
        jobs: goldenAttrs.jobs.map((job) => job.id !== "rust" ? job : { ...job, runsOn: "false" })
      }))
    ).toContain("    runs-on: \"false\"\n")
    expect(
      render(attrsOf({
        ...goldenAttrs,
        jobs: goldenAttrs.jobs.map((job) => job.id !== "rust" ? job : { ...job, runsOn: "[self-hosted, null]" })
      }))
    ).toContain("    runs-on: [\"self-hosted\", \"null\"]\n")
  })

  it("refuses a runs-on collection it cannot render as the label set it declares", () => {
    const withRunner = (runsOn: string): never =>
      attrsOf({
        ...goldenAttrs,
        gates: [],
        jobs: [{
          id: "test",
          runsOn,
          toolchain: CiToolchain.Needs({ runtimes: [node] }),
          steps: [{ verb: Verb.Test, pattern: "//..." }]
        }]
      })
    for (const runsOn of ["[self-hosted, my label]", "{group: ubuntu, labels: [x]}", "[self-hosted,]", "[]"]) {
      expect(() => render(withRunner(runsOn))).toThrow(/is not a runner label set/)
    }
    expect(render(withRunner("[self-hosted, linux]"))).toContain("    runs-on: [\"self-hosted\", \"linux\"]\n")
  })

  /**
   * The generated steps are the only thing the pipeline runs. `--help` made one
   * a usage message that exits 0 — a green pipeline that built and tested
   * nothing — and `*` reached the runner's shell to be expanded against the
   * checkout.
   */
  it("refuses a pattern that is not the CLI's label grammar", () => {
    for (
      const pattern of [
        "--help",
        "-h",
        "*",
        "//*",
        "//packages/*",
        "//packages/*:build",
        "//packages/*:*",
        "//packages/...:*",
        "//..:*",
        "...",
        "packages/smithers/flows/core",
        "//",
        "//..",
        "//packages/../../etc",
        "//packages//core",
        "//packages/smithers/flows/core:",
        "//packages/smithers/flows/core/...:",
        "//packages/smithers/flows/core/...:a:b",
        "//packages/smithers/flows/core/...:--help",
        "//packages/../...:build",
        "//./packages",
        "//packages/./core",
        "//.../core",
        "//.-x:build",
        "//..smithers/flows",
        "//packages/smithers/flows/core:a:b",
        "//packages/smithers/flows/core:--help",
        "//packages/smithers/flows/core build",
        "//packages/smithers/flows/core;rm -rf /",
        "//packages/smithers/flows/core'",
        "//... && curl example.test"
      ]
    ) {
      const attrs = attrsOf({
        ...goldenAttrs,
        gates: [],
        jobs: [{
          id: "test",
          runsOn: "ubuntu-latest",
          toolchain: CiToolchain.Needs({ runtimes: [node] }),
          steps: [{ verb: Verb.Test, pattern }]
        }]
      })
      const message = (() => {
        try {
          render(attrs)
          return "rendered"
        } catch (cause) {
          return (cause as Error).message
        }
      })()
      expect({ pattern, refused: message.includes("is not a target pattern") }).toEqual({ pattern, refused: true })
    }
  })

  it("renders every supported pattern as one quoted shell word", () => {
    // `//packages/...:bunTest` is the recursive pattern narrowed to one target
    // name: the Bun matrix is the packages that declare the key, so the step
    // names the key instead of a central file listing the packages.
    for (
      const pattern of [
        "//...",
        "//packages/...",
        "//packages/smithers/flows/core",
        "//packages/smithers/flows/core:build",
        "//:ci",
        "//packages/smithers:*",
        "//:*",
        "//...:bunTest",
        "//packages/...:bunTest",
        // A hidden directory names a package too: a repository's own flows
        // live under `.smithers/flows` (M-49).
        "//.smithers/flows:pack",
        "//.smithers/flows/...",
        "//.smithers/flows/coding:check"
      ]
    ) {
      const rendered = render(attrsOf({
        ...goldenAttrs,
        gates: [],
        jobs: [{
          id: "test",
          runsOn: "ubuntu-latest",
          toolchain: CiToolchain.Needs({ runtimes: [node] }),
          steps: [{ verb: Verb.Test, pattern }]
        }]
      }))
      expect(rendered).toContain(`      - if: \${{ !cancelled() && steps.setup.conclusion == 'success' }}
        run: "pnpm exec smthrs test '${pattern}' --verbose"
`)
      expect(parseWorkflow(rendered).jobs[0]!.steps.map((step) => step.run))
        .toContain(`pnpm exec smthrs test '${pattern}' --verbose`)
    }
  })

  it("refuses a parallelism no runner could honour", () => {
    for (const parallelism of [0, -1, 257, 1.5]) {
      expect(() =>
        GithubCiGen({
          ...goldenAttrs,
          gates: [],
          jobs: [{
            id: "test",
            runsOn: "ubuntu-latest",
            toolchain: CiToolchain.Needs({ runtimes: [node] }),
            steps: [{ verb: Verb.Test, pattern: "//...", parallelism }]
          }]
        } as never)
      ).toThrow()
    }
    const constructed = attrsOf({
      ...goldenAttrs,
      gates: [],
      jobs: [{
        id: "test",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({ runtimes: [node] }),
        steps: [{ verb: Verb.Test, pattern: "//..." }]
      }]
    }) as unknown as Record<string, unknown>
    for (const parallelism of [0, -1, 257, 1.5]) {
      expect(() =>
        render({
          ...constructed,
          jobs: [{
            id: "test",
            runsOn: "ubuntu-latest",
            toolchain: CiToolchain.Needs({ runtimes: [node] }),
            steps: [{ verb: Verb.Test, pattern: "//...", parallelism }]
          }]
        } as never)
      ).toThrow(/parallelism/)
    }
  })

  it("emits only verbs the CLI actually defines", async () => {
    const cli = await Fs.readFile(NodePath.resolve(import.meta.dirname, "../../build-cli/src/Cli.ts"), "utf8")
    const commands = new Set([...cli.matchAll(/\.command\("([\w-]+)"/g)].map((match) => match[1]!))
    expect(commands.size).toBeGreaterThan(0)
    expect(Verb.all.map(Verb.kind).filter((verb) => !commands.has(verb))).toEqual([])
    expect(commands.has("ci")).toBe(true)
    // `review` is not in `Verb.all` — `ci` does not aggregate it — so the
    // command it names is asserted on its own.
    expect(commands.has(Verb.command(Verb.Review))).toBe(true)
    const emitted = new Set<string>()
    for (const verb of [...Verb.all, Verb.Ci]) {
      const rendered = render(attrsOf({
        ...goldenAttrs,
        gates: [],
        jobs: [{
          id: "test",
          runsOn: "ubuntu-latest",
          toolchain: CiToolchain.Needs({ runtimes: [node] }),
          steps: [{ verb, pattern: "//..." }]
        }]
      }))
      for (const [, emittedVerb] of rendered.matchAll(/pnpm exec smthrs ([\w-]+) /g)) emitted.add(emittedVerb!)
    }
    expect([...emitted].filter((verb) => !commands.has(verb))).toEqual([])
  })

  it("refuses to render review on a candidate checkout outside a trusted review host", () => {
    expect(() =>
      render(attrsOf({
        ...goldenAttrs,
        gates: [],
        jobs: [{
          id: "review",
          runsOn: "ubuntu-latest",
          toolchain: CiToolchain.Needs({ runtimes: [node] }),
          steps: [{ verb: Verb.Review, pattern: "//..." }]
        }]
      }))
    ).toThrow(/trusted review host/)
  })

  it("renders the declared checkout depth, beside submodules and never on its own default", () => {
    // `actions/checkout` fetches ONE commit by default, which leaves a pull
    // request with no `refs/remotes/origin/main`. A target expanding
    // `Smithers.gitDiff("origin/main")` then dies at plan time with
    // `bad revision`, taking every target in the same invocation with it. The
    // job that runs those targets declares the depth it needs; every other job
    // keeps the default single-commit depth.
    const withDepth = render(attrsOf({
      ...goldenAttrs,
      gates: [],
      jobs: [{
        id: "deep-history",
        runsOn: "ubuntu-latest",
        continueOnError: true,
        toolchain: CiToolchain.Needs({ runtimes: [node], fetchDepth: 0 }),
        steps: [{ name: "Full history tests", verb: Verb.Test, pattern: "//..." }]
      }]
    }))
    expect(withDepth).toContain(
      `      - uses: "${actions.checkout}"
        with:
          "fetch-depth": "0"
          "persist-credentials": "false"
`
    )
    expect(withDepth).toContain("        run: \"pnpm exec smthrs test '//...' --verbose\"\n")

    const both = render(attrsOf({
      ...goldenAttrs,
      gates: [],
      jobs: [{
        id: "deep",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({ runtimes: [node], submodules: true, fetchDepth: 50 }),
        steps: [{ verb: Verb.Test, pattern: "//..." }]
      }]
    }))
    expect(both).toContain(
      `      - uses: "${actions.checkout}"
        with:
          "submodules": "recursive"
          "fetch-depth": "50"
          "persist-credentials": "false"
`
    )

    const bare = render(attrsOf({
      ...goldenAttrs,
      gates: [],
      jobs: [{
        id: "shallow",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({ runtimes: [node] }),
        steps: [{ verb: Verb.Test, pattern: "//..." }]
      }]
    }))
    expect(bare).not.toContain("fetch-depth")
    expect(bare).toContain(`      - uses: "${actions.checkout}"
        with:
          "persist-credentials": "false"
      - uses: "${actions.setupPnpm}"
`)
  })

  it("does not let a ci step satisfy a review gate", () => {
    // `ci` aggregates lint, build, test, and docs, so a `ci` step performs any
    // gate on one of them. It plans no review target at all, so a `ci` step
    // accepted here would be a coverage claim the pipeline never checks.
    const ciStep: Parameters<typeof satisfiesGate>[0] = { verb: Verb.Ci, pattern: "//..." }
    expect(satisfiesGate(ciStep, { name: "docs", verb: Verb.Docs, pattern: "//..." })).toBe(true)
    expect(satisfiesGate(ciStep, { name: "reviews", verb: Verb.Review, pattern: "//..." })).toBe(false)
    expect(
      satisfiesGate({ verb: Verb.Review, pattern: "//..." }, { name: "reviews", verb: Verb.Review, pattern: "//..." })
    ).toBe(true)
    // And the render refuses a pipeline whose only step is the aggregate.
    expect(() =>
      render(attrsOf({
        ...goldenAttrs,
        gates: [{ name: "reviews", verb: Verb.Review, pattern: "//..." }],
        jobs: [{
          id: "test",
          runsOn: "ubuntu-latest",
          toolchain: CiToolchain.Needs({ runtimes: [node] }),
          steps: [{ verb: Verb.Ci, pattern: "//..." }]
        }]
      }))
    ).toThrow(/reviews \(review \/\/\.\.\.\)/)
  })

  it("refuses a checkout depth that is not a whole number of commits", () => {
    for (const fetchDepth of [-1, 1.5]) {
      expect(() => CiToolchain.Needs({ runtimes: [node], fetchDepth })).toThrow(/fetchDepth/)
    }
  })

  it("installs the owning package's pinned Playwright browser before test targets", () => {
    const rendered = render(attrsOf({
      ...goldenAttrs,
      gates: [],
      jobs: [{
        id: "probes",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({
          runtimes: [node],
          playwright: CiToolchain.Playwright({ cwd: "packages/smithers/ui", browsers: ["chromium"] })
        }),
        steps: [{ verb: Verb.Test, pattern: "//packages/smithers/ui:browserProbes" }]
      }]
    }))
    expect(rendered).toContain(
      "cd 'packages/smithers/ui'\n          pnpm exec playwright install --with-deps 'chromium'"
    )
    expect(rendered.indexOf("exec playwright install")).toBeLessThan(rendered.indexOf("pnpm exec smthrs test"))
    for (const cwd of ["../outside", "/outside", ""]) {
      expect(() => CiToolchain.Playwright({ cwd, browsers: ["chromium"] })).toThrow()
    }
    expect(() => CiToolchain.Playwright({ cwd: "packages/smithers/ui", browsers: [] as never })).toThrow()
  })

  it("derives the browser assertion and the artifact upload from declarations", () => {
    const rendered = render(attrsOf({
      ...goldenAttrs,
      gates: [],
      jobs: [{
        id: "e2e",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({
          runtimes: [node],
          browser: CiToolchain.Browser({ executable: "/usr/bin/google-chrome", reason: "the runner image ships it" }),
          artifacts: CiToolchain.Artifacts({
            artifact: "e2e-artifacts",
            sources: [{ from: "/tmp/shot-*.png" }, { from: "apps/reports", as: "reports" }]
          })
        }),
        steps: [{ verb: Verb.Test, pattern: "//apps/app" }]
      }]
    }))
    expect(rendered).toContain("          if [ ! -x '/usr/bin/google-chrome' ]; then\n")
    expect(rendered).toContain("          '/usr/bin/google-chrome' --version\n")
    expect(rendered).toContain("          mkdir -p \"$RUNNER_TEMP/e2e-artifacts\"\n")
    // Each copy is existence-guarded: a green run leaves no screenshots, and an
    // unexpanded glob handed to a bare `cp` fails the whole job (PR #1631).
    expect(rendered).toContain(
      "          for f in '/tmp/shot-'*'.png'; do if [ -e \"$f\" ]; then cp -R -- \"$f\" \"$RUNNER_TEMP/e2e-artifacts\"; fi; done\n"
    )
    // A fixed source needs the existence guard alone. Looping over one quoted
    // literal is SC2041 to the shellcheck actionlint runs, which failed the
    // required job on run 33442975322 at `.github/workflows/ci.yml:123:9`.
    expect(rendered).toContain(
      "          if [ -e 'apps/reports' ]; then cp -R -- 'apps/reports' \"$RUNNER_TEMP/e2e-artifacts/reports\"; fi\n"
    )
    expect(rendered).not.toContain("cp -R -- '/tmp/shot-'*'.png'")
    expect(rendered).not.toContain("2>/dev/null || true")
    expect(rendered).toContain("          \"if-no-files-found\": \"ignore\"\n")
    const steps = parseWorkflow(rendered).jobs.find((job) => job.id === "e2e")!.steps
    expect(steps.filter((step) => step.condition === "always()").map((step) => [step.name, step.condition])).toEqual([
      ["Collect e2e-artifacts", "always()"],
      ["Upload e2e-artifacts", "always()"]
    ])
    expect(steps.find((step) => step.run?.includes("smthrs test"))?.condition).toBe(independentGate)
  })

  it("installs and verifies the certified npm after Node and before workspace gates", () => {
    const rendered = render(attrsOf({
      ...goldenAttrs,
      gates: [],
      jobs: [{
        id: "test",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({ runtimes: [CiToolchain.Node({ release: "26.15.1", npmRelease: "11.16.0" })] }),
        steps: [{ name: "Required gate", verb: Verb.Test, pattern: "//scripts/..." }]
      }]
    }))
    const steps = parseWorkflow(rendered).jobs[0]!.steps
    const nodeIndex = steps.findIndex((step) => step.uses === actions.setupNode)
    const npmIndex = steps.findIndex((step) => step.name === "Install certified npm")
    expect(npmIndex).toBe(nodeIndex + 1)
    expect(steps[npmIndex]!.run).toBe([
      "npm install --global 'npm@11.16.0' --ignore-scripts --no-audit --no-fund",
      "test \"$(npm --version)\" = '11.16.0'"
    ].join("\n"))
    expect(steps[npmIndex]!.shell).toBe("bash")
    expect(steps[npmIndex]!.condition).toBeUndefined()
    expect(npmIndex).toBeLessThan(steps.findIndex((step) => step.name === "Required gate"))
    expect(() => CiToolchain.Node({ release: "26.15.1", npmRelease: "10.9.3" as never })).toThrow()
  })

  it("points setup-node at a version file instead of naming a release", () => {
    // One number, in a file every environment reads: the setup action through
    // `node-version-file`, a shell bootstrap with no Node to parse JSON, and a
    // developer's fnm or nvm. A literal in the workflow is a second place for
    // the same fact to drift.
    const rendered = render(attrsOf({
      ...goldenAttrs,
      gates: [],
      jobs: [{
        id: "test",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({ runtimes: [CiToolchain.Node({ versionFile: ".node-version" })] }),
        steps: [{ name: "Required gate", verb: Verb.Test, pattern: "//scripts/..." }]
      }]
    }))
    expect(rendered).toContain([
      `      - uses: "${actions.setupNode}"`,
      "        with:",
      "          \"node-version-file\": \".node-version\"",
      "          \"cache\": \"pnpm\""
    ].join("\n"))
    expect(rendered).not.toContain("\"node-version\"")
  })

  it("refuses a Node declaration with both sources or neither, or a path off the checkout", () => {
    for (const options of [{}, { release: "26.15.1" as const, versionFile: ".node-version" }]) {
      expect(() => CiToolchain.Node(options)).toThrow(/exactly one of release or versionFile/)
    }
    for (const versionFile of ["/etc/node-version", "../.node-version", "sub/../../escape"]) {
      expect(() => CiToolchain.Node({ versionFile })).toThrow(/workspace-relative/)
    }
  })

  it("refuses a declared path or diagnostic a shell would reinterpret", () => {
    for (const executable of ["/usr/bin/chrome; rm -rf /", "$(which chrome)", "/usr/bin/../../etc/passwd"]) {
      expect(() => CiToolchain.Browser({ executable, reason: "because" })).toThrow(/is not a usable/)
    }
    expect(() =>
      render(attrsOf({
        ...goldenAttrs,
        gates: [],
        jobs: [{
          id: "e2e",
          runsOn: "ubuntu-latest",
          toolchain: {
            ...CiToolchain.Needs({ runtimes: [node] }),
            browser: { executable: "/usr/bin/chrome", reason: "it's `there`" }
          },
          steps: [{ verb: Verb.Test, pattern: "//..." }]
        }]
      }))
    ).toThrow(/not usable as a generated diagnostic/)
  })

  /**
   * The workflow-lint step runs actionlint, and actionlint runs shellcheck over
   * every generated script. A source with no glob rendered
   * `for f in 'apps/reports'; do ...`, one quoted literal as the whole list,
   * which shellcheck reports as SC2041 ("This is a literal string. To run as a
   * command, use $(..) instead of '..'"). That finding failed the required
   * `test` job on run 33442975322 at `.github/workflows/ci.yml:123:9` while the
   * pipeline it lints was otherwise fine.
   *
   * A loop is what a GLOB needs. A fixed path needs the existence guard alone,
   * and gets it.
   */
  it("collects a fixed artifact source without looping over one literal", () => {
    const steps = artifactSteps({
      artifact: "e2e-artifacts",
      sources: [{ from: "/tmp/shot-*.png" }, { from: "apps/reports", as: "reports" }]
    })
    const script = steps[0]!.run!
    expect(script).toContain(
      "if [ -e 'apps/reports' ]; then cp -R -- 'apps/reports' \"$RUNNER_TEMP/e2e-artifacts/reports\"; fi"
    )
    // The glob still needs the loop: `cp` on an unexpanded pattern exits 1.
    expect(script).toContain(
      "for f in '/tmp/shot-'*'.png'; do if [ -e \"$f\" ]; then cp -R -- \"$f\" \"$RUNNER_TEMP/e2e-artifacts\"; fi; done"
    )
    // No `for` loop anywhere whose whole list is a single quoted literal.
    expect(script.split("\n").filter((line) => /^\s*for \w+ in '[^'*]*';/.test(line))).toEqual([])
  })

  it("renders required artifact collection through the workflow declaration", () => {
    const sources = [{ from: "reports/results.xml", required: true }, { from: "shot-*.png" }]
    const rendered = render(attrsOf({
      ...goldenAttrs,
      gates: [],
      jobs: [{
        id: "evidence",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({
          artifacts: CiToolchain.Artifacts({ artifact: "test-evidence", sources })
        }),
        steps: [{ verb: Verb.Test, pattern: "//apps/app" }]
      }]
    }))
    expect(rendered).toContain("\"if-no-files-found\": \"error\"")
    expect(rendered).toContain("Required artifact source is missing: reports/results.xml")
    const steps = parseWorkflow(rendered).jobs.find((job) => job.id === "evidence")!.steps
    expect(steps.filter((step) => step.name?.includes("test-evidence")).map((step) => step.condition))
      .toEqual(["always()", "always()"])
  })

  it.each(["report.txt", "report-*.txt"])("fails collection for a missing required source: %s", async (from) => {
    const directory = await Fs.mkdtemp(NodePath.join(tmpdir(), "required-artifacts-"))
    try {
      // An optional source can populate the upload without satisfying a required source.
      await Fs.writeFile(NodePath.join(directory, "optional.txt"), "diagnostics")
      const sources = [{ from: "optional.txt" }, { from, required: true }]
      const steps = artifactSteps(CiToolchain.Artifacts({ artifact: "evidence", sources }))
      const result = spawnSync("bash", ["-e", "-c", steps[0]!.run!], {
        cwd: directory,
        env: { ...process.env, RUNNER_TEMP: directory },
        encoding: "utf8"
      })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(1)
      expect(result.stdout + result.stderr).toContain(`Required artifact source is missing: ${from}`)
      expect(steps[1]!.with!["if-no-files-found"]).toBe("error")
    } finally {
      await Fs.rm(directory, { recursive: true, force: true })
    }
  })

  it.each([undefined, false, true])("renders the upload policy for required: %s", (required) => {
    const sources = [{ from: "report.txt", required }]
    const upload = CiToolchain.Artifacts({ artifact: "evidence", sources })
    expect(upload.sources[0]).toEqual(required === undefined ? { from: "report.txt" } : sources[0])
    expect(artifactSteps(upload)[1]!.with!["if-no-files-found"]).toBe(required ? "error" : "ignore")
  })

  it.each([undefined, false, true])("copies present literal and glob sources with required: %s", async (required) => {
    const directory = await Fs.mkdtemp(NodePath.join(tmpdir(), "present-artifacts-"))
    try {
      await Fs.writeFile(NodePath.join(directory, "report.txt"), "report")
      await Fs.writeFile(NodePath.join(directory, "shot-1.txt"), "first")
      await Fs.writeFile(NodePath.join(directory, "shot-2.txt"), "second")
      const sources = [{ from: "report.txt", as: "renamed.txt", required }, { from: "shot-*.txt", required }]
      const script = artifactSteps(CiToolchain.Artifacts({ artifact: "evidence", sources }))[0]!.run!
      const result = spawnSync("bash", ["-e", "-c", script], {
        cwd: directory,
        env: { ...process.env, RUNNER_TEMP: directory },
        encoding: "utf8"
      })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(await Fs.readFile(NodePath.join(directory, "evidence/renamed.txt"), "utf8")).toBe("report")
      expect(await Fs.readFile(NodePath.join(directory, "evidence/shot-1.txt"), "utf8")).toBe("first")
      expect(await Fs.readFile(NodePath.join(directory, "evidence/shot-2.txt"), "utf8")).toBe("second")
    } finally {
      await Fs.rm(directory, { recursive: true, force: true })
    }
  })

  it.each([undefined, false])("allows missing optional sources with required: %s", async (required) => {
    const directory = await Fs.mkdtemp(NodePath.join(tmpdir(), "optional-artifacts-"))
    try {
      const sources = [{ from: "report.txt", required }, { from: "shot-*.txt", required }]
      const steps = artifactSteps(CiToolchain.Artifacts({ artifact: "evidence", sources }))
      const result = spawnSync("bash", ["-e", "-c", steps[0]!.run!], {
        cwd: directory,
        env: { ...process.env, RUNNER_TEMP: directory }
      })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(await Fs.readdir(NodePath.join(directory, "evidence"))).toEqual([])
      expect(steps[1]!.with!["if-no-files-found"]).toBe("ignore")
    } finally {
      await Fs.rm(directory, { recursive: true, force: true })
    }
  })

  it.each([false, true])("fails when a present source cannot copy with required: %s", async (required) => {
    const directory = await Fs.mkdtemp(NodePath.join(tmpdir(), "failed-artifacts-"))
    try {
      await Fs.writeFile(NodePath.join(directory, "report.txt"), "report")
      const sources = [{ from: "report.txt", as: "missing-parent/report.txt", required }]
      const script = artifactSteps(CiToolchain.Artifacts({ artifact: "evidence", sources }))[0]!.run!
      const result = spawnSync("bash", ["-e", "-c", script], {
        cwd: directory,
        env: { ...process.env, RUNNER_TEMP: directory }
      })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(1)
    } finally {
      await Fs.rm(directory, { recursive: true, force: true })
    }
  })

  it("allows an artifact declaration with no sources", () => {
    expect(artifactSteps(CiToolchain.Artifacts({ artifact: "evidence", sources: [] }))[1]!.with!["if-no-files-found"])
      .toBe("ignore")
  })

  it("validates artifact values again at the rendering boundary", () => {
    expect(() => artifactSteps({ artifact: "artifacts; touch pwned", sources: [] })).toThrow(/artifact name/)
    expect(() => artifactSteps({ artifact: "artifacts", sources: [{ from: "$(touch pwned)" }] })).toThrow(
      /artifact source/
    )
  })

  it("maps a declared secret onto the repository secret of the same name", () => {
    const rendered = render(attrsOf({
      ...goldenAttrs,
      cacheUrlSecret: Secret("REMOTE_CACHE_URL"),
      cacheTokenSecret: Secret("PROJECT_CACHE_TOKEN")
    }))
    expect(rendered).toContain(
      "          \"REMOTE_CACHE_URL\": \"${{ secrets.REMOTE_CACHE_URL }}\"\n" +
        "          \"PROJECT_CACHE_TOKEN\": \"${{ secrets.PROJECT_CACHE_TOKEN }}\""
    )
  })
})

describe("the split cache credential", () => {
  const readerJob = {
    id: "reader",
    runsOn: "ubuntu-latest",
    toolchain: CiToolchain.Needs({ runtimes: [node] }),
    steps: [{ name: "Workspace targets", verb: Verb.Ci, pattern: "//packages/..." }]
  }
  const publisherJob = {
    id: "publish",
    runsOn: "ubuntu-latest",
    publishesToCache: true,
    toolchain: CiToolchain.Needs({ runtimes: [node] }),
    steps: [{ name: "Warm the cache", verb: Verb.Ci, pattern: "//packages/..." }]
  }
  /** A workflow with the split declared: one untrusted reader, one trunk writer. */
  const splitAttrs = {
    ...goldenAttrs,
    gates: [],
    cacheUrlSecret: Secret("REMOTE_CACHE_URL"),
    cacheTokenSecret: Secret("CACHE_READ_TOKEN"),
    cacheWriteTokenSecret: Secret("CACHE_WRITE_TOKEN"),
    cacheWriteEnvironment: "cache-publish",
    cacheWriteRepository: "smithersai/smithers",
    jobs: [readerJob, publisherJob]
  }

  it("renders the write credential and its guard only into the publishing job", () => {
    const rendered = render(attrsOf(splitAttrs))
    const readerBlock = rendered.slice(rendered.indexOf("  \"reader\":"), rendered.indexOf("  \"publish\":"))
    const publishBlock = rendered.slice(rendered.indexOf("  \"publish\":"))
    expect(publishBlock).toContain(
      "    if: ${{ github.event_name == 'push' && github.repository == 'smithersai/smithers' && " +
        "github.event.repository.default_branch != '' && " +
        "github.ref == format('refs/heads/{0}', github.event.repository.default_branch) }}"
    )
    expect(publishBlock).toContain("          \"CACHE_READ_TOKEN\": \"${{ secrets.CACHE_READ_TOKEN }}\"")
    expect(publishBlock).toContain("          \"CACHE_WRITE_TOKEN\": \"${{ secrets.CACHE_WRITE_TOKEN }}\"")
    // The guard decides whether the job starts; the environment decides
    // whether GitHub hands it the secret, whatever the workflow file says.
    expect(publishBlock).toContain("    environment: \"cache-publish\"")
    // The reader pulls at full speed and can publish nothing: read entries
    // only, no write entry, no guard.
    expect(readerBlock).toContain("          \"CACHE_READ_TOKEN\": \"${{ secrets.CACHE_READ_TOKEN }}\"")
    expect(readerBlock).not.toContain("CACHE_WRITE_TOKEN")
    expect(readerBlock).not.toMatch(/^    if:/m)
    expect(readerBlock).not.toMatch(/^    environment:/m)
    expect(() => parseWorkflow(rendered)).not.toThrow()
  })

  it("namespaces PR publications for shared and split credentials without namespacing trunk", () => {
    for (const attrs of [splitAttrs, { ...goldenAttrs, cacheTokenSecret: Secret("LEGACY_TOKEN") }]) {
      const rendered = render(attrsOf(attrs))
      expect(rendered).toContain(
        "\"SMITHERS_CACHE_NAMESPACE\": \"${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || '' }}\""
      )
      expect(render(attrsOf({ ...attrs, pullRequest: false }))).not.toContain("SMITHERS_CACHE_NAMESPACE")
    }
    const rendered = render(attrsOf(splitAttrs))
    expect(rendered.slice(rendered.indexOf("  \"publish\":"))).not.toContain("SMITHERS_CACHE_NAMESPACE")
    expect(render(goldenAttrs)).not.toContain("SMITHERS_CACHE_NAMESPACE")
  })

  it("keeps extra push triggers from granting publication authority", () => {
    const rendered = render(attrsOf({ ...splitAttrs, pushBranches: ["main", "release"] }))
    expect(rendered).toContain(
      "    if: ${{ github.event_name == 'push' && github.repository == 'smithersai/smithers' && " +
        "github.event.repository.default_branch != '' && " +
        "github.ref == format('refs/heads/{0}', github.event.repository.default_branch) }}"
    )
  })

  it("refuses a publishing job with no declared write credential", () => {
    const {
      cacheWriteTokenSecret: _dropped,
      cacheWriteEnvironment: _environment,
      cacheWriteRepository: _repository,
      ...withoutWrite
    } = splitAttrs
    expect(() => render(attrsOf(withoutWrite))).toThrow(/no cacheWriteTokenSecret is declared/)
  })

  it("refuses a write credential outside a GitHub environment", () => {
    const { cacheWriteEnvironment: _dropped, ...withoutEnvironment } = splitAttrs
    expect(() => render(attrsOf(withoutEnvironment))).toThrow(/needs cacheWriteEnvironment/)
    expect(() => render(attrsOf({ ...splitAttrs, cacheWriteEnvironment: "${{ github.ref }}" })))
      .toThrow(/needs cacheWriteEnvironment/)
    const { cacheWriteTokenSecret: _write, cacheWriteRepository: _repository, ...withoutWrite } = splitAttrs
    expect(() => render(attrsOf({ ...withoutWrite, jobs: [readerJob] })))
      .toThrow(/cacheWriteEnvironment is declared but no cacheWriteTokenSecret/)
  })

  it("refuses a declared write credential no job publishes with", () => {
    expect(() => render(attrsOf({ ...splitAttrs, jobs: [readerJob] })))
      .toThrow(/no job declares publishesToCache/)
  })

  it("refuses read and write credentials naming the same variable", () => {
    expect(() => render(attrsOf({ ...splitAttrs, cacheTokenSecret: Secret("CACHE_WRITE_TOKEN") })))
      .toThrow(/name the same variable/)
  })

  it("refuses a publishing job whose guard can never be true", () => {
    // `pullRequest` stays true, so the workflow keeps a trigger and the
    // refusal is the guard's, not the no-trigger throw's.
    expect(() => render(attrsOf({ ...splitAttrs, pushBranches: [] })))
      .toThrow(/guard can never be true/)
  })

  it("refuses a push branch the guard expression cannot carry", () => {
    expect(() => render(attrsOf({ ...splitAttrs, pushBranches: ["b'ranch"] })))
      .toThrow(/cannot be embedded in the publish guard/)
  })

  it("refuses a gate only a publishing job would satisfy", () => {
    // The publishing job is skipped on every pull request, so a gate it alone
    // carries would go unchecked exactly where gates matter.
    const gated = {
      ...splitAttrs,
      gates: [{ name: "workspace graph", verb: Verb.Test, pattern: "//packages/...", job: "publish" }]
    }
    expect(() => render(attrsOf(gated))).toThrow(/does not run workspace graph/)
  })
})

describe("GithubCiGen target wiring", () => {
  const checkingAttrs = {
    workflowName: "CI",
    pushBranches: ["main"],
    pullRequest: true,
    workflowDispatch: true,
    cancelInProgress: true,
    jobs: [],
    requiredJobs: [],
    gates: [],
    output: ".github/workflows/ci.yml",
    packageManager
  }

  it("defaults to the non-mutating check mode", () => {
    const metadata = Target.metadata(GithubCiGen(checkingAttrs) as never)
    expect((metadata.attrs as { readonly mode: string }).mode).toBe("check")
    // The workflow file is a declared input, so editing it re-keys the target.
    expect(metadata.inputs.map((input) => (input as { readonly path: string }).path))
      .toContain("//.github/workflows/ci.yml")
    expect(metadata.cacheable).toBe(true)
  })

  it("declares every workflow an Actionlint requirement names as a check-mode input, once each", () => {
    const linting = (workflows: ReadonlyArray<string>) => ({
      id: "lint",
      runsOn: "ubuntu-latest",
      toolchain: CiToolchain.Needs({ workflowLint: CiToolchain.Actionlint({ release: "1.7.11", workflows }) }),
      steps: [{ name: "Index", verb: Verb.Lint, pattern: "//:targetIndex" }]
    })
    const checking = Target.metadata(GithubCiGen({
      ...checkingAttrs,
      jobs: [
        linting([".github/workflows/release.yml", ".github/workflows/ci.yml"]),
        { ...linting(["./.github/workflows/release.yml", ".github/actions/*.yml"]), id: "again" }
      ]
    }) as never)
    expect(checking.inputs).toEqual([
      { _tag: "File", path: "//.github/workflows/ci.yml" },
      { _tag: "File", path: "//.github/workflows/release.yml" },
      { _tag: "Glob", pattern: "//.github/actions/*.yml", exclude: [] }
    ])
    // A writing target declares no inputs; its lint form declares the same set.
    const writing = Target.metadata(GithubCiGen({
      ...checkingAttrs,
      mode: "write",
      jobs: [linting([".github/workflows/release.yml"])]
    }) as never)
    expect(writing.inputs).toEqual([])
    expect(writing.forKind("lint").inputs).toEqual([
      { _tag: "File", path: "//.github/workflows/ci.yml" },
      { _tag: "File", path: "//.github/workflows/release.yml" }
    ])
  })

  it("maps the lint verb of a writing target to the checking form", () => {
    const metadata = Target.metadata(GithubCiGen({ ...goldenAttrs }) as never)
    expect((metadata.attrs as { readonly mode: string }).mode).toBe("write")
    expect((metadata.forKind("lint").attrs as { readonly mode: string }).mode).toBe("check")
    // A writing target is not cacheable; its checking form is.
    expect(metadata.cacheable).toBe(false)
    expect(metadata.forKind("lint").cacheable).toBe(true)
    expect((metadata.forKind("build").attrs as { readonly mode: string }).mode).toBe("write")
  })

  it("plans the rendered workflow through the declared generated-file mode", () => {
    const writing = plannedCalls(GithubCiGen({ ...goldenAttrs }) as never)
    expect(writing).toEqual([{
      action: "smithers-build/write-file",
      payload: { path: goldenAttrs.output, contents: golden }
    }])

    const checking = plannedCalls(GithubCiGen({ ...goldenAttrs, mode: "check" }) as never)
    expect(checking).toEqual([{
      action: "smithers-build/check-file",
      payload: { path: goldenAttrs.output, contents: golden }
    }])
  })
})

/**
 * One build matrix over the platforms, instead of one copy-pasted job per
 * platform.
 *
 * The generator emits no `if:` key, so a lane that is allowed to be red cannot
 * say so with a condition. It says so with data: each row carries its own
 * `advisory` bit in an `include:` row, and the job's `continue-on-error` reads
 * that bit out of the matrix context. A platform is promoted from advisory to
 * required by flipping one boolean in PACKAGE.ts, which is a diff a reviewer can
 * read, and the promotion is checked — a job listed in `requiredJobs` whose
 * every lane is advisory is refused rather than rendered.
 */
describe("a platform matrix", () => {
  const toolchain = CiToolchain.Needs({ runtimes: [node] })
  const step = { name: "Package test targets", verb: Verb.Test, pattern: "//packages/..." }
  const matrixJob = {
    id: "packages",
    name: "package suites",
    matrixNameSuffix: "os",
    matrix: [
      { os: "ubuntu-latest", advisory: false },
      { os: "macos-latest", advisory: true },
      { os: "windows-latest", advisory: true }
    ],
    timeoutMinutes: 60,
    toolchain,
    steps: [step]
  }
  const withMatrixJob = (job: unknown, requiredJobs: ReadonlyArray<string> = []): never =>
    attrsOf({ ...goldenAttrs, gates: [], requiredJobs, jobs: [job] })

  it("adds the full FFmpeg tools to the macOS path before terminal tests only when declared", () => {
    const media = CiToolchain.Needs({ runtimes: [node], apt: CiToolchain.Apt({ packages: ["ffmpeg"] }) })
    const rendered = render(withMatrixJob({ ...matrixJob, toolchain: media }))
    const install = rendered.indexOf("brew install --quiet ffmpeg-full")
    expect(rendered).toContain("elif [ \"$RUNNER_OS\" = macOS ]; then")
    expect(install).toBeGreaterThan(rendered.indexOf("elif [ \"$RUNNER_OS\" = macOS ]; then"))
    expect(rendered).toContain("media_bin=\"$(brew --prefix ffmpeg-full)/bin\"")
    expect(rendered.indexOf("\"$media_bin/ffmpeg\" -version")).toBeGreaterThan(install)
    expect(rendered.indexOf("\"$media_bin/ffprobe\" -version")).toBeGreaterThan(install)
    const path = rendered.indexOf("\"$media_bin\" >> \"$GITHUB_PATH\"")
    expect(path).toBeGreaterThan(install)
    expect(path).toBeLessThan(rendered.indexOf("Package test targets"))
    const { matrix, matrixNameSuffix, ...single } = matrixJob
    for (const runsOn of ["macos-latest", "windows-latest", "ubuntu-latest"]) {
      const output = render(withMatrixJob({ ...single, runsOn, toolchain: media }))
      expect(output.includes("ffmpeg-full")).toBe(runsOn === "macos-latest")
    }
    const noMedia = CiToolchain.Needs({ runtimes: [node], apt: CiToolchain.Apt({ packages: ["strace"] }) })
    const mac = render(withMatrixJob({ ...single, runsOn: "macos-latest", toolchain: noMedia }))
    expect(mac).not.toContain("ffmpeg-full")
    expect(render(withMatrixJob(matrixJob))).not.toContain("ffmpeg-full")
  })

  it("prepares FFmpeg and ffprobe before Windows terminal tests only when declared", () => {
    const media = CiToolchain.Needs({ runtimes: [node], apt: CiToolchain.Apt({ packages: ["ffmpeg"] }) })
    const rendered = render(withMatrixJob({ ...matrixJob, toolchain: media }))
    expect(rendered).toContain("elif [ \"$RUNNER_OS\" = Windows ]; then")
    expect(rendered).toContain("choco install ffmpeg --yes --no-progress")
    expect(rendered.indexOf("ffmpeg -version")).toBeGreaterThan(rendered.indexOf("choco install"))
    expect(rendered.indexOf("ffprobe -version")).toBeGreaterThan(rendered.indexOf("ffmpeg -version"))
    expect(rendered.indexOf("ffprobe -version")).toBeLessThan(rendered.indexOf("Package test targets"))
    const { matrix, matrixNameSuffix, ...single } = matrixJob
    for (const runsOn of ["windows-latest", "ubuntu-latest"]) {
      const output = render(withMatrixJob({ ...single, runsOn, toolchain: media }))
      expect(output.includes("choco install ffmpeg")).toBe(runsOn === "windows-latest")
    }
    expect(render(withMatrixJob(matrixJob))).not.toContain("choco install ffmpeg")
  })

  it("preserves literal matrix names unless the OS suffix is requested", () => {
    const { matrixNameSuffix, ...literal } = matrixJob
    expect(render(withMatrixJob(literal))).toContain("name: \"package suites\"\n")
    const { name, ...unnamed } = matrixJob
    expect(() => render(withMatrixJob(unnamed))).toThrow(/matrixNameSuffix/)
    expect(() => render(withMatrixJob({ ...matrixJob, matrixNameSuffix: "input" }))).toThrow()
    const { matrix, continueOnError, ...single } = { ...matrixJob, continueOnError: false }
    expect(() => render(withMatrixJob({ ...single, runsOn: "ubuntu-latest" }))).toThrow(/matrixNameSuffix/)
  })

  it("refuses expressions in a matrix job's declared name", () => {
    expect(() => render(withMatrixJob({ ...matrixJob, name: "package suites (${{ matrix.os }})" }))).toThrow(
      /GitHub expression/
    )
  })

  it("renders one job over every declared platform, with the advisory bit as data", () => {
    const rendered = render(withMatrixJob(matrixJob, ["packages"]))
    expect(rendered).toContain(
      "  \"packages\":\n    name: \"package suites (${{ matrix.os }})\"\n    strategy:\n      fail-fast: false\n      matrix:\n        os: [\"ubuntu-latest\", \"macos-latest\", \"windows-latest\"]\n        include:\n          - os: \"ubuntu-latest\"\n            advisory: false\n          - os: \"macos-latest\"\n            advisory: true\n          - os: \"windows-latest\"\n            advisory: true\n    runs-on: ${{ matrix.os }}\n    timeout-minutes: 60\n    continue-on-error: ${{ matrix.advisory }}\n    steps:\n"
    )
    // Every row runs the same steps, rendered once.
    expect(rendered.split("smthrs test '//packages/...'").length - 1).toBe(1)
    // The rule the whole module rests on survives the new key.
    expect(rendered).not.toMatch(otherCondition)
  })

  it("keeps result artifacts distinct across platform legs and rerun attempts", () => {
    const rendered = render(attrsOf({ ...goldenAttrs, results: true, gates: [], jobs: [matrixJob] }))
    expect(rendered).toContain("smthrs-results-packages-${{ strategy.job-index }}-${{ github.run_attempt }}")
    const job = parseWorkflow(rendered).jobs[0]!
    const upload = job.steps.at(-1)!
    expect(upload.name).toBe("Upload smthrs results")
    expect(upload.condition).toBe("always()")
    expect(upload.uses).toBe(actions.uploadArtifact)
    expect(job.steps[0]!.name).toBe("Start smthrs results")
  })

  it("renders deterministically and reads back as one job", () => {
    const rendered = render(withMatrixJob(matrixJob))
    expect(render(withMatrixJob(matrixJob))).toBe(rendered)
    const workflow = parseWorkflow(rendered)
    expect(workflow.jobs.map((job) => job.id)).toEqual(["packages"])
    expect(workflow.jobs[0]!.runsOn).toBe("${{ matrix.os }}")
    expect(workflow.jobs[0]!.condition).toBeUndefined()
    expect(workflow.jobs[0]!.continueOnError).toBe("${{ matrix.advisory }}")
  })

  it("refuses a job that declares both a runner and a matrix, or neither", () => {
    expect(() => render(withMatrixJob({ ...matrixJob, runsOn: "ubuntu-latest" })))
      .toThrow(/declares both runs-on and a matrix/)
    const { matrix: _matrix, matrixNameSuffix: _suffix, ...noRunner } = matrixJob
    expect(() => render(withMatrixJob(noRunner))).toThrow(/declares no runs-on and no matrix/)
  })

  it("refuses a matrix row that is not one runner label", () => {
    for (const os of ["[self-hosted, linux]", "${{ matrix.os }}", "ubuntu latest"]) {
      expect(() => render(withMatrixJob({ ...matrixJob, matrix: [{ os, advisory: false }] })))
        .toThrow(/is not a runner label; use one label per matrix row/)
    }
    // The schema refuses an empty label before `render` ever sees it.
    expect(() => withMatrixJob({ ...matrixJob, matrix: [{ os: "", advisory: false }] }))
      .toThrow(/length of at least 1/)
  })

  it("quotes matrix labels that resemble YAML scalars", () => {
    for (const os of ["false", "on", "123"]) {
      const source = render(withMatrixJob({ ...matrixJob, matrix: [{ os, advisory: false }] }))
      expect(source).toContain(`os: [${JSON.stringify(os)}]`)
    }
  })

  it("refuses an empty matrix and a repeated platform", () => {
    expect(() => render(withMatrixJob({ ...matrixJob, matrix: [] }))).toThrow(/declares an empty matrix/)
    expect(() =>
      render(withMatrixJob({
        ...matrixJob,
        matrix: [{ os: "ubuntu-latest", advisory: false }, { os: "ubuntu-latest", advisory: true }]
      }))
    ).toThrow(/repeats the matrix platform "ubuntu-latest"/)
  })

  /**
   * A job-level `continue-on-error: true` would make every row advisory while
   * the include rows still claim otherwise: two descriptions of one thing, free
   * to disagree.
   */
  it("refuses a job-level advisory bit beside a per-row one", () => {
    expect(() => render(withMatrixJob({ ...matrixJob, continueOnError: true })))
      .toThrow(/declares continue-on-error beside a matrix/)
  })

  /**
   * `requiredJobs` is the list of lanes the pipeline promises to run. A lane
   * that is advisory everywhere runs nothing the pipeline can fail on, so
   * naming it required is a claim the workflow does not keep.
   */
  it("refuses a required job whose every lane is advisory", () => {
    expect(() =>
      render(withMatrixJob(
        { ...matrixJob, matrix: matrixJob.matrix.map((row) => ({ ...row, advisory: true })) },
        ["packages"]
      ))
    ).toThrow(/required job "packages" is advisory on every platform/)
    expect(() =>
      render(attrsOf({
        ...goldenAttrs,
        gates: [],
        requiredJobs: ["rust"],
        jobs: goldenAttrs.jobs.map((job) => job.id !== "rust" ? job : { ...job, continueOnError: true })
      }))
    ).toThrow(/required job "rust" is advisory on every platform/)
  })

  /**
   * A language toolchain must be installed BEFORE the package manager.
   *
   * `actions/setup-go` prepends its own bin directories to PATH. Emitted after
   * `pnpm/action-setup`, it displaced the pnpm shim corepack had put there, and
   * the job's own `pnpm exec smthrs` still resolved while every nested
   * target the build tool spawned died with `spawn pnpm ENOENT` in under a
   * second. Fifty-one targets failed at once, across every package, and read
   * like fifty-one defects rather than one ordering mistake.
   *
   * Nothing about the YAML shows this: both steps are present and both are
   * well-formed either way. Only the order says whose PATH entry survives, so
   * the order is what this pins.
   */
  it("installs the language toolchains before the package manager claims PATH", () => {
    const rendered = render(attrsOf({
      ...goldenAttrs,
      jobs: goldenAttrs.jobs.map((job) =>
        job.id !== "test" ? job : {
          ...job,
          toolchain: CiToolchain.Needs({
            runtimes: [node],
            go: CiToolchain.Go({ release: "1.26.0" }),
            foundry: CiToolchain.Foundry({ release: "v1.8.1" })
          })
        }
      )
    }))
    const at = (needle: string): number => {
      const index = rendered.indexOf(needle)
      expect(index).toBeGreaterThan(-1)
      return index
    }
    expect(at("actions/setup-go")).toBeLessThan(at("pnpm/action-setup"))
    expect(at("foundry-rs/foundry-toolchain")).toBeLessThan(at("pnpm/action-setup"))
    expect(rendered).toContain("\"GITHUB_TOKEN\": \"${{ secrets.GITHUB_TOKEN }}\"")
    expect(at("pnpm/action-setup")).toBeLessThan(at("pnpm install --frozen-lockfile"))
  })

  it("still admits no free-form command through the matrix", () => {
    expect(Object.keys(Job.fields).sort())
      .toEqual([
        "continueOnError",
        "id",
        "matrix",
        "matrixNameSuffix",
        "name",
        "publishesToCache",
        "rememberAttempts",
        "runsOn",
        "shardTimings",
        "shards",
        "steps",
        "timeoutMinutes",
        "toolchain"
      ])
    expect(Object.keys(MatrixRow.fields).sort()).toEqual(["advisory", "os"])
  })
})

/**
 * One job split across machines: a matrix over shard indexes, each machine
 * running `--shard <index>/<count>` over the same selection, so the job is
 * declared once however many machines run it.
 */
describe("a shard matrix", () => {
  const shardedJob = {
    id: "test",
    name: "workspace graph",
    runsOn: "ubuntu-latest",
    shards: 3,
    timeoutMinutes: 40,
    toolchain: CiToolchain.Needs({ runtimes: [node] }),
    steps: [{ name: "Workspace targets", verb: Verb.Ci, pattern: "//packages/...", parallelism: 2 }]
  }
  const withShardedJob = (job: unknown, extra: Readonly<Record<string, unknown>> = {}): never =>
    attrsOf({ ...goldenAttrs, gates: [], requiredJobs: ["test"], jobs: [job], ...extra })

  it("keeps attempt memory opt-in, restricted to Linux shards and separate from gates", () => {
    const job = { ...shardedJob, rememberAttempts: true }
    const before = Yaml.parse(render(withShardedJob(shardedJob)))
    const after = Yaml.parse(render(withShardedJob(job)))
    const steps = after.jobs.test.steps as Array<{ name: string; if?: string; with?: Record<string, string> }>
    const extra = steps.filter((step) => step.name?.endsWith("attempt times"))
    expect(extra.map((step) => step.name)).toEqual([
      "Restore attempt times",
      "Apply attempt times",
      "Collect attempt times",
      "Save attempt times"
    ])
    const branch =
      "github.event_name == 'push' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)"
    expect(extra.map((step) => step.if)).toEqual([
      `\${{ ${branch} }}`,
      `\${{ ${branch} }}`,
      `\${{ !cancelled() && steps.setup.conclusion == 'success' && ${branch} }}`,
      `\${{ !cancelled() && steps.collect_attempts.conclusion == 'success' && ${branch} }}`
    ])
    expect(extra[2]).toHaveProperty("id", "collect_attempts")
    expect(steps.indexOf(extra[2]!)).toBeGreaterThan(steps.findIndex((step) => step.name === "Workspace targets"))
    const restore = extra[0]!.with!
    expect(restore["key"]).toBe(extra[3]!.with!["key"])
    expect(restore["restore-keys"]).toContain("${{ github.job }}-${{ matrix.shard }}-")
    expect(restore["path"]).toBe("${{ runner.temp }}/confinement-attempts.json")
    expect(extra[3]!.with!["path"]).toBe(restore["path"])
    expect(extra[3]!.with).not.toHaveProperty("restore-keys")
    after.jobs.test.steps = steps.filter((step) => !extra.includes(step))
    expect(after).toEqual(before)
    const invalidTiming = expect.objectContaining({
      _tag: "smithers-build/InvalidShardTimings",
      message: "GithubCiGen: rememberAttempts requires a sharded ubuntu-latest job"
    })
    expect(() => render(withShardedJob({ ...job, runsOn: "macos-latest" }))).toThrow(invalidTiming)
    const { shards: _shards, ...unsharded } = job
    expect(() => render(withShardedJob(unsharded))).toThrow(invalidTiming)
  })

  it.skipIf(process.platform === "win32")(
    "round trips only retry identities and original times on fresh runners",
    async () => {
      const job = { ...shardedJob, rememberAttempts: true }
      const steps = Yaml.parse(render(withShardedJob(job))).jobs.test.steps as Array<
        { name: string; run: string; env: Record<string, string> }
      >
      const root = await Fs.mkdtemp(NodePath.join(tmpdir(), "smithers-attempts-"))
      const evidence = NodePath.join(root, ".flows/evidence")
      const file = NodePath.join(root, "confinement-attempts.json")
      const invoke = (verb: string) => {
        const { run: script, env } = steps.find((step) => step.name === verb + " attempt times")!
        const result = spawnSync("bash", ["-ec", script], {
          cwd: root,
          env: { ...env, PATH: process.env.PATH, RUNNER_TEMP: root },
          encoding: "utf8"
        })
        expect(result.status, result.stderr).toBe(0)
        expect(result.stdout).not.toContain("do-not-export")
      }
      const build = "b".repeat(64), id = "c".repeat(64), at = Date.now() - 1_000
      const record = {
        format: "smthrs-confined-attempt/1",
        at,
        build,
        label: "do-not-export",
        output: ["do-not-export"]
      }
      const seed = (name: string, content: unknown) =>
        Fs.writeFile(NodePath.join(evidence, name + ".json"), JSON.stringify(content))
      try {
        invoke("Apply")
        await Fs.mkdir(evidence, { recursive: true })
        await seed(id, record)
        await seed(id + ".rights", record)
        await seed("a".repeat(64), { ...record, recorder: "strace" })
        await seed("d".repeat(64), { ...record, at: at - 86_400_000 })
        await seed("e".repeat(64), { ...record, format: "other" })
        await Fs.symlink(id + ".json", NodePath.join(evidence, "f".repeat(64) + ".json"))
        invoke("Collect")
        expect(JSON.parse(await Fs.readFile(file, "utf8"))).toEqual([[id, build, at]])
        await Fs.rm(evidence, { recursive: true })
        await Fs.writeFile(
          file,
          JSON.stringify([
            ["../escape", build, at],
            null,
            [id, build, at, "extra"],
            ["a".repeat(64), build, at - 86_400_000],
            [id, "invalid", at],
            [id, build, Date.now() + 86_400_000],
            [id, build, at]
          ])
        )
        invoke("Apply")
        expect(await Fs.readdir(evidence)).toEqual([id + ".json"])
        expect(JSON.parse(await Fs.readFile(NodePath.join(evidence, id + ".json"), "utf8")))
          .toMatchObject({ format: record.format, build, at })
        await seed(id, record)
        invoke("Apply")
        expect(JSON.parse(await Fs.readFile(NodePath.join(evidence, id + ".json"), "utf8"))).toEqual(record)
        await Fs.rm(evidence, { recursive: true })
        await Fs.symlink(root, evidence)
        invoke("Apply")
        await expect(Fs.stat(NodePath.join(root, id + ".json"))).rejects.toMatchObject({ code: "ENOENT" })
        invoke("Collect")
        expect(await Fs.readFile(file, "utf8")).toBe("[]")
      } finally {
        await Fs.rm(root, { force: true, recursive: true })
      }
    },
    30_000
  )

  it("renders one job over every shard, each step running its own shard", () => {
    const rendered = render(withShardedJob(shardedJob))
    expect(rendered).toContain(
      "  \"test\":\n    name: \"workspace graph (shard ${{ matrix.shard }}/3)\"\n    strategy:\n      fail-fast: false\n      matrix:\n        shard: [0, 1, 2]\n    runs-on: \"ubuntu-latest\"\n    timeout-minutes: 40\n    steps:\n"
    )
    expect(rendered).toContain("smthrs ci '//packages/...' --jobs 2 --shard ${{ matrix.shard }}/3 ")
    // Every shard runs the same steps, rendered once.
    expect(rendered.split("smthrs ci '//packages/...'").length - 1).toBe(1)
    expect(rendered).not.toMatch(otherCondition)
    const workflow = parseWorkflow(rendered)
    expect(workflow.jobs.map((job) => job.id)).toEqual(["test"])
  })

  it("leaves an unsharded job and its steps without a shard", () => {
    const { shards: _shards, ...whole } = shardedJob
    const rendered = render(withShardedJob(whole))
    expect(rendered).not.toContain("--shard")
    expect(rendered).not.toContain("strategy:")
    expect(rendered).toContain("name: \"workspace graph\"\n")
  })

  it("keeps result artifacts distinct across shards and rerun attempts", () => {
    const rendered = render(withShardedJob(shardedJob, { results: true }))
    expect(rendered).toContain("smthrs-results-test-${{ strategy.job-index }}-${{ github.run_attempt }}")
  })

  it("refuses shards beside a platform matrix", () => {
    const { runsOn: _runsOn, ...noRunner } = shardedJob
    expect(() => render(withShardedJob({ ...noRunner, matrix: [{ os: "ubuntu-latest", advisory: false }] })))
      .toThrow(/declares both shards and a platform matrix; declare one/)
  })

  it.each([1, 0, 257, 2.5])("refuses %d shards", (shards) => {
    expect(() => withShardedJob({ ...shardedJob, shards })).toThrow()
  })

  it("renders --timings beside --shard when shardTimings is declared, and omits it otherwise", () => {
    const withoutTimings = render(withShardedJob(shardedJob))
    expect(withoutTimings).not.toContain("--timings")
    const rendered = render(withShardedJob({ ...shardedJob, shardTimings: "packages/repo-targets/ci/timings.json" }))
    expect(rendered).toContain(
      "smthrs ci '//packages/...' --jobs 2 --shard ${{ matrix.shard }}/3 --timings 'packages/repo-targets/ci/timings.json' --verbose"
    )
    expect(rendered).not.toMatch(otherCondition)
  })

  it("refuses shardTimings without shards, with an unsafe path, or on a non-ci step", () => {
    const { shards: _shards, ...unsharded } = shardedJob
    expect(() => render(withShardedJob({ ...unsharded, shardTimings: "packages/repo-targets/ci/timings.json" })))
      .toThrow(/declares shardTimings without shards/)
    for (const badPath of ["/etc/timings.json", "../timings.json", "ci/a b.json", "ci/a'b.json", "ci//timings.json"]) {
      expect(() => render(withShardedJob({ ...shardedJob, shardTimings: badPath })), badPath).toThrow(
        /shardTimings .* is not a workspace-relative file path/
      )
    }
    expect(() =>
      render(withShardedJob({
        ...shardedJob,
        shardTimings: "packages/repo-targets/ci/timings.json",
        steps: [{ name: "Tests", verb: Verb.Test, pattern: "//packages/...", parallelism: 2 }]
      }))
    ).toThrow(/declares shardTimings for a non-ci step; only ci accepts --timings/)
  })
})

describe("system packages", () => {
  it("renders one apt step that is a no-op on a runner without apt-get", () => {
    const apt = CiToolchain.Apt({ packages: ["bubblewrap", "iproute2"] })
    expect(CiToolchain.Needs({ apt }).apt).toEqual(apt)
    const rendered = render({
      ...goldenAttrs,
      jobs: [{
        id: "test",
        name: "test",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({ runtimes: [node], apt }),
        steps: [{ name: "Targets", verb: Verb.Test, pattern: "//packages/..." }]
      }],
      gates: []
    })
    expect(rendered).toContain("- name: \"Install system packages\"")
    expect(rendered).toContain("shell: \"bash\"")
    expect(rendered).toContain("if command -v apt-get >/dev/null 2>&1; then")
    expect(rendered).toContain("sudo apt-get install -y -qq --no-install-recommends 'bubblewrap' 'iproute2'")
    expect(rendered).not.toMatch(otherCondition)
  })

  it("lets a bubblewrap a confined target starts make its own namespace, only where bubblewrap is declared", () => {
    const unload = "    sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict"
    for (const packages of [["bubblewrap"], ["iproute2"]] as const) {
      const rendered = render({
        ...goldenAttrs,
        jobs: [{
          id: "sandbox",
          name: "sandbox",
          runsOn: "ubuntu-latest",
          toolchain: CiToolchain.Needs({ runtimes: [node], apt: CiToolchain.Apt({ packages }) }),
          steps: [{ verb: Verb.Test, pattern: "//packages/..." }]
        }],
        gates: []
      })
      const sysctl = rendered.indexOf("sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0")
      if (packages[0] === "bubblewrap") {
        expect(rendered).toContain("  if [ -e /etc/apparmor.d/bwrap-userns-restrict ]; then")
        expect(rendered.indexOf(unload)).toBeGreaterThan(sysctl)
        expect(sysctl).toBeGreaterThan(-1)
      } else {
        expect(rendered).not.toContain("bwrap-userns-restrict")
        expect(sysctl).toBe(-1)
      }
    }
  })

  it("installs a declared Zig from its own archive, checked against Zig's sum, and nothing where none is declared", async () => {
    const job = (zig: boolean) =>
      render({
        ...goldenAttrs,
        jobs: [{
          id: "zig",
          name: "zig",
          runsOn: "ubuntu-latest",
          toolchain: CiToolchain.Needs({
            runtimes: [node],
            ...(zig ? { zig: CiToolchain.Zig({ release: "0.17.1" }) } : {})
          }),
          steps: [{ verb: Verb.Test, pattern: "//packages/..." }]
        }],
        gates: []
      })
    const rendered = job(true)
    expect(rendered).toContain("- name: \"Install Zig\"")
    expect(rendered).toContain(
      "  Linux-x86_64) archive=zig-x86_64-linux-0.17.1 sum=3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a ;;"
    )
    expect(rendered).toContain("  Darwin-arm64) archive=zig-aarch64-macos-0.17.1")
    expect(rendered).toContain("  *) exit 0 ;;")
    expect(rendered).toContain("https://ziglang.org/download/0.17.1/$archive.tar.xz")
    expect(rendered).toContain("shasum -a 256 -c -")
    expect(rendered).toContain("echo \"$RUNNER_TEMP/$archive\" >> \"$GITHUB_PATH\"")
    expect(job(false)).not.toContain("Install Zig")
    expect(job(false)).not.toContain("Cache Zig archive")
    expect(rendered).toContain("actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830")
    expect(rendered).toContain("${{ runner.temp }}/smithers-zig-0.17.1.tar.xz")
    expect(rendered).toContain("smithers-zig-v1-${{ runner.os }}-${{ runner.arch }}-0.17.1")
    const steps = parseWorkflow(rendered).jobs.find((item) => item.id === "zig")!.steps
    const install = steps.findIndex((step) => step.name === "Install Zig")
    expect(steps[install - 1]!.name).toBe("Cache Zig archive")
    const directory = await Fs.mkdtemp(NodePath.join(tmpdir(), "zig archive "))
    try {
      // Run the generated shell offline. A rejected download must never reach tar.
      const script = [
        "uname() { if [[ \"$1\" = -s ]]; then echo Linux; else echo x86_64; fi; }",
        "curl() { echo download; echo \"$PAYLOAD\" > \"$file\"; }",
        "shasum() { read -r digest path; [[ \"$path\" = \"$file\" && \"$(cat \"$file\")\" = verified ]]; }",
        "tar() { echo extract; }",
        steps[install]!.run!
      ].join("\n")
      const run = (payload: string) =>
        spawnSync("bash", ["-e", "-c", script], {
          env: {
            ...process.env,
            RUNNER_TEMP: directory,
            GITHUB_PATH: NodePath.join(directory, "path"),
            PAYLOAD: payload
          },
          encoding: "utf8"
        })
      expect(run("verified")).toMatchObject({ status: 0, stdout: "download\nextract\n" })
      expect(run("unused")).toMatchObject({ status: 0, stdout: "extract\n" })
      const archive = NodePath.join(directory, "smithers-zig-0.17.1.tar.xz")
      await Fs.writeFile(archive, "corrupt")
      expect(run("verified")).toMatchObject({ status: 0, stdout: "download\nextract\n" })
      await Fs.writeFile(archive, "corrupt")
      expect(run("invalid")).toMatchObject({ status: 1, stdout: "download\n" })
    } finally {
      await Fs.rm(directory, { recursive: true, force: true })
    }
  })

  it("provisions sshd privilege separation only for a declared SSH server", () => {
    for (const packages of [["openssh-server"], ["bubblewrap"]] as const) {
      const rendered = render({
        ...goldenAttrs,
        jobs: [{
          id: "ssh",
          name: "ssh",
          runsOn: "ubuntu-latest",
          toolchain: CiToolchain.Needs({ runtimes: [node], apt: CiToolchain.Apt({ packages }) }),
          steps: [{ verb: Verb.Test, pattern: "//packages/..." }]
        }],
        gates: []
      })
      expect(rendered.includes("sudo install -d -m 0755 /run/sshd")).toBe(packages[0] === "openssh-server")
    }
  })

  it("turns the containerd image store on for a job that declares it, under bash, with no if key", () => {
    const rendered = render({
      ...goldenAttrs,
      jobs: [{
        id: "test",
        name: "test",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({ runtimes: [node], docker: CiToolchain.Docker({ imageStore: "containerd" }) }),
        steps: [{ name: "Targets", verb: Verb.Test, pattern: "//packages/..." }]
      }],
      gates: []
    })
    expect(rendered).toContain("- name: \"Enable the containerd image store\"")
    expect(rendered).toContain("shell: \"bash\"")
    expect(rendered).toContain("containerd-snapshotter")
    expect(rendered).toContain("sudo systemctl restart docker")
    expect(rendered).not.toMatch(otherCondition)
    const without = render({
      ...goldenAttrs,
      jobs: [{
        id: "test",
        name: "test",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({ runtimes: [node] }),
        steps: [{ name: "Targets", verb: Verb.Test, pattern: "//packages/..." }]
      }],
      gates: []
    })
    expect(without).not.toContain("containerd image store")
    // Without mirrors the step keeps its driver guard and adds none.
    expect(rendered).toContain("!= overlayfs")
    expect(rendered).not.toContain("registry-mirrors")
  })

  it("adds declared Docker Hub mirrors to the daemon in the same step, restarting only on a change", () => {
    const mirror = "https://mirror.gcr.io"
    const docker = CiToolchain.Docker({ imageStore: "containerd", registryMirrors: [mirror] })
    expect(docker).toEqual({ imageStore: "containerd", registryMirrors: [mirror] })
    expect(CiToolchain.Docker({ imageStore: "containerd", registryMirrors: [] })).toEqual({ imageStore: "containerd" })
    for (const refused of ["http://mirror.gcr.io", "https://mirror.gcr.io'; rm -rf /", "mirror.gcr.io", ""]) {
      expect(() => CiToolchain.Docker({ imageStore: "containerd", registryMirrors: [refused] })).toThrow(
        "is not an https URL"
      )
    }
    const rendered = render({
      ...goldenAttrs,
      jobs: [{
        id: "test",
        name: "test",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({ runtimes: [node], docker }),
        steps: [{ name: "Targets", verb: Verb.Test, pattern: "//packages/..." }]
      }],
      gates: []
    })
    const start = rendered.indexOf("- name: \"Enable the containerd image store\"")
    const step = rendered.slice(start, rendered.indexOf("shell: \"bash\"", start))
    expect(start).toBeGreaterThan(-1)
    expect(step).toContain(`--argjson mirrors '["https://mirror.gcr.io"]'`)
    expect(step).toContain(`.features["containerd-snapshotter"] = true`)
    expect(step).toContain("$have + ($mirrors - $have)")
    expect(step).toContain("sudo systemctl restart docker")
    expect(step).not.toContain("!= overlayfs")
    expect(step).not.toMatch(otherCondition)
  })

  it("puts a PostgreSQL server on PATH on every runner, under bash, as the job's last setup step", () => {
    const postgres = CiToolchain.Postgres({ release: "18" })
    expect(CiToolchain.Needs({ postgres }).postgres).toEqual(postgres)
    const rendered = render({
      ...goldenAttrs,
      jobs: [{
        id: "test",
        name: "test",
        runsOn: "ubuntu-latest",
        toolchain: CiToolchain.Needs({
          runtimes: [node],
          apt: CiToolchain.Apt({ packages: ["bubblewrap"] }),
          postgres
        }),
        steps: [{ name: "Targets", verb: Verb.Test, pattern: "//packages/..." }]
      }],
      gates: []
    })
    const step = rendered.slice(rendered.indexOf("- name: \"Install PostgreSQL\""))
    expect(rendered.indexOf("Install system packages")).toBeLessThan(rendered.indexOf("Install PostgreSQL"))
    expect(step).toMatch(/^- name: "Install PostgreSQL"\n\s+id: setup\n/)
    expect(step).toContain("shell: \"bash\"")
    expect(step).toContain("sudo apt-get install -y -qq --no-install-recommends 'postgresql-18'")
    expect(step).toContain("pg_bin=/usr/lib/postgresql/18/bin")
    expect(step).toContain("brew install --quiet 'postgresql@18'")
    expect(step).toContain(`floor=${CiToolchain.postgresFloor}`)
    expect(step).toContain("printf '%s\\n' \"$path_entry\" >> \"$GITHUB_PATH\"")
    expect(rendered).not.toMatch(otherCondition)
    expect(() => CiToolchain.Postgres({ release: "16" as never })).toThrow()
  })

  it("refuses a package name apt would not accept", () => {
    expect(() => CiToolchain.Apt({ packages: ["bubble wrap"] })).toThrow()
    expect(() => CiToolchain.Apt({ packages: [] })).toThrow()
  })

  it("installs the declared Playwright browsers after workspace dependencies", () => {
    const job = {
      ...goldenAttrs.jobs[0]!,
      toolchain: CiToolchain.Needs({
        playwright: CiToolchain.Playwright({ cwd: "packages/smithers/ui", browsers: ["chromium", "webkit"] })
      })
    }
    const steps = toolchainSteps(goldenAttrs, job)
    const browsers = steps.find((step) => step.name === "Install Playwright browsers")!
    expect(() => CiToolchain.Playwright({ cwd: "packages/smithers/ui", browsers: [] as never })).toThrow()
    expect(browsers.run).toBe("cd 'packages/smithers/ui'\npnpm exec playwright install --with-deps 'chromium' 'webkit'")
    expect(steps.indexOf(browsers)).toBeGreaterThan(
      steps.findIndex((step) => step.run?.includes("install --frozen-lockfile"))
    )
    expect(toolchainSteps(goldenAttrs, goldenAttrs.jobs[0]!).some((step) => step.name === browsers.name)).toBe(false)
  })
})

// Decision 0127: Drift's gates never ran on main because the reporting job only
// awaited a main-pinned callee whose root setup refused by design. The job that
// carries the verdict now runs every gate itself, as the runner user.
describe("per-commit drift workflow", () => {
  const drift: Job = {
    id: "drift",
    name: "Per-commit drift",
    runsOn: "ubuntu-latest",
    toolchain: CiToolchain.Needs({
      install: true,
      cargoBinaries: [{
        package: "smithers-ffi",
        binary: "smithers-jj-export",
        toolchain: "1.98.0",
        environment: "SMITHERS_WORKSPACE_JJ_EXPORT_BINARY",
        platforms: ["linux", "darwin", "win32"]
      }]
    }),
    steps: [
      { name: "Target index drift", verb: Verb.Lint, pattern: "//:targetIndex" },
      { name: "Generated CI workflow", verb: Verb.Lint, pattern: "//:ci" }
    ]
  }
  const attrs: Attrs = attrsOf({
    ...goldenAttrs,
    workflowName: "Drift",
    workflowDispatch: false,
    concurrency: "commit",
    knownRed: ".github/ci-known-red.json",
    jobs: [drift],
    gates: [],
    requiredJobs: ["drift"]
  })
  it("runs every gate in the job that reports the verdict, after checkout", () => {
    const workflow = Yaml.parse(render(attrs))
    expect(Object.keys(workflow.jobs)).toEqual(["drift"])
    const job = workflow.jobs.drift
    expect(job.name).toBe("Per-commit drift")
    expect(job).not.toHaveProperty("needs")
    expect(job).not.toHaveProperty("uses")
    expect(job.steps[0]).toEqual({
      uses: "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
      with: { "persist-credentials": "false" }
    })
    const runs: Array<string> = job.steps.flatMap((step: { run?: string }) => step.run ?? [])
    expect(runs.filter((run) => run.startsWith("pnpm exec smthrs "))).toEqual([
      "pnpm exec smthrs lint '//:targetIndex' --known-red '.github/ci-known-red.json' --verbose",
      "pnpm exec smthrs lint '//:ci' --known-red '.github/ci-known-red.json' --verbose"
    ])
    const actions: Array<string> = job.steps.flatMap((step: { uses?: string }) => step.uses ?? [])
    // Only third-party actions pinned by full SHA; never this repository's own.
    expect(actions.length).toBeGreaterThan(1)
    for (const uses of actions) expect(uses).toMatch(/^(?!\.|smithersai\/)[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/)
    expect(job).not.toHaveProperty("permissions")
    expect(JSON.stringify(job)).not.toMatch(/sudo|secrets\.|continue-on-error/)
  })
  it("keeps one non-cancelling group per commit on push and pull_request", () => {
    const workflow = Yaml.parse(render(attrs))
    expect(workflow.on).toEqual({ push: { branches: ["main"] }, pull_request: null })
    expect(workflow.permissions).toEqual({ contents: "read" })
    expect(workflow.concurrency).toEqual({
      group: "${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}-${{ github.sha }}",
      "cancel-in-progress": false
    })
  })
  it("waits for the native filesystem helper before running independent gates", () => {
    const workflow = Yaml.parse(render(attrs))
    const steps = workflow.jobs.drift.steps
    const helper = steps.find((step: { name?: string }) => step.name === "Install native smithers-jj-export")
    expect(helper).toMatchObject({ id: "setup", shell: "bash" })
    expect(helper).not.toHaveProperty("if")
    expect(helper.run).toContain("cargo +1.98.0 build --locked -p 'smithers-ffi' --bin 'smithers-jj-export'")
    expect(helper.run).toContain("\"$RUNNER_TEMP/smithers-native/smithers-jj-export$native_suffix\"")
    expect(helper.run).toContain("'SMITHERS_WORKSPACE_JJ_EXPORT_BINARY' \"$native_path\" >> \"$GITHUB_ENV\"")
    const gates = steps.filter((step: { run?: string }) => step.run?.startsWith("pnpm exec smthrs "))
    expect(gates).toHaveLength(2)
    for (const gate of gates) {
      expect(steps.indexOf(gate)).toBeGreaterThan(steps.indexOf(helper))
      expect(gate.if).toBe("${{ !cancelled() && steps.setup.conclusion == 'success' }}")
    }
    expect(steps.filter((step: { id?: string }) => step.id === "setup")).toEqual([helper])
    expect(JSON.stringify(workflow)).not.toMatch(/sudo|apt-get|sysctl|secrets\./)
  })
  it("admits no reusable-workflow verdict or pre-checkout setup declaration", () => {
    for (const key of ["workflowCall", "trustedWorkflowRevision"]) expect(Object.keys(Attrs.fields)).not.toContain(key)
    expect(Object.keys(Job.fields)).not.toContain("trustedSetupRevision")
  })
})

describe("toolchain schema admission", () => {
  const fields = [
    {
      name: "registry mirror",
      bad: ["x'; printf injected; '", "http://mirror.example", "https://mirror.example/a'b", ""],
      good: ["https://mirror.example", "https://mirror.example:443/cache/path"],
      needs: (value: string) => ({ docker: { imageStore: "containerd" as const, registryMirrors: [value] } }),
      make: (value: string) => CiToolchain.DockerSetup.make({ imageStore: "containerd", registryMirrors: [value] })
    },
    {
      name: "browser executable",
      bad: ["chrome; printf injected", "-chrome", "chrome*", "/usr/../bin/chrome", ""],
      good: ["chrome", "/usr/bin/chromium", "./bin/chrome"],
      needs: (value: string) => ({ browser: { executable: value, reason: "browser tests" } }),
      make: (value: string) => CiToolchain.SystemBrowser.make({ executable: value, reason: "browser tests" })
    },
    {
      name: "artifact source",
      bad: ["reports'; printf injected; '", "../reports", "reports/../private", ""],
      good: ["reports/results.xml", "reports/*.xml"],
      needs: (value: string) => ({ artifacts: { artifact: "evidence", sources: [{ from: value }] } }),
      make: (value: string) => CiToolchain.ArtifactSource.make({ from: value })
    },
    {
      name: "artifact destination",
      bad: ["reports'; printf injected; '", "../reports", ""],
      good: ["results", "reports/results.xml"],
      needs: (value: string) => ({ artifacts: { artifact: "evidence", sources: [{ from: "reports", as: value }] } }),
      make: (value: string) => CiToolchain.ArtifactSource.make({ from: "reports", as: value })
    },
    {
      name: "artifact name",
      bad: ["evidence'; printf injected; '", "../evidence", ""],
      good: ["evidence", "test-results"],
      needs: (value: string) => ({ artifacts: { artifact: value, sources: [] } }),
      make: (value: string) => CiToolchain.ArtifactUpload.make({ artifact: value, sources: [] })
    },
    {
      name: "workflow path",
      bad: ["ci.yml'; printf injected; '", "../ci.yml", ""],
      good: [".github/workflows/ci.yml", ".github/workflows/*.yml"],
      needs: (value: string) => ({
        workflowLint: { release: "1.7.11" as const, workflows: [value] }
      }),
      make: (value: string) => CiToolchain.WorkflowLint.make({ release: "1.7.11", workflows: [value] })
    },
    {
      name: "Node version file",
      bad: ["/version", "../.node-version", "sub/../../version", "version'; printf injected; '", ""],
      good: [".node-version", "toolchain/node-version", "node..version"],
      needs: (value: string) => ({
        runtimes: [{ name: "node" as const, versionFile: value, cachePackageStore: true }]
      }),
      make: (value: string) => Schema.decodeUnknownSync(CiToolchain.NodeVersionFile)(value)
    }
  ]

  it.each(fields)("refuses unsafe $name values through every schema entry point", ({ bad, needs, make }) => {
    for (const value of bad) {
      const raw = { ...CiToolchain.Needs(), ...needs(value) }
      expect(() => make(value), value).toThrow()
      expect(() => CiToolchain.Needs(raw), value).toThrow()
      expect(() => CiToolchain.Toolchain.make(raw), value).toThrow()
      expect(() => Schema.decodeUnknownSync(CiToolchain.Toolchain)(raw), value).toThrow()
    }
  })

  it.each(fields)("admits usable $name values through every schema entry point", ({ good, needs, make }) => {
    for (const value of good) {
      const raw = { ...CiToolchain.Needs(), ...needs(value) }
      expect(() => make(value), value).not.toThrow()
      expect(CiToolchain.Needs(raw)).toMatchObject(raw)
      expect(CiToolchain.Toolchain.make(raw)).toMatchObject(raw)
      expect(Schema.decodeUnknownSync(CiToolchain.Toolchain)(raw)).toMatchObject(raw)
    }
  })

  it("refuses a raw mirror payload before it can enter a generated shell script", () => {
    const unsafe = {
      ...CiToolchain.Needs({ runtimes: [node] }),
      docker: { imageStore: "containerd" as const, registryMirrors: ["x'; printf injected; '"] }
    }
    expect(() =>
      render({
        ...goldenAttrs,
        gates: [],
        jobs: [{
          id: "test",
          runsOn: "ubuntu-latest",
          toolchain: unsafe,
          steps: [{ verb: Verb.Test, pattern: "//..." }]
        }]
      })
    ).toThrow()
  })
})

it("renders --skip-other-hosts on a TargetStep when skipOtherHosts is true", () => {
  const rendered = render({
    ...goldenAttrs,
    gates: [],
    jobs: [{
      id: "test",
      runsOn: "windows-latest",
      toolchain: CiToolchain.Needs({ runtimes: [node] }),
      steps: [{ verb: Verb.Test, pattern: "//packages/a:linuxOnly", skipOtherHosts: true }]
    }]
  })
  expect(rendered).toContain("--skip-other-hosts --verbose")
})
