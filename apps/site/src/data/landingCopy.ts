const fixDefinition = `const noFiles = { readSet: [], writeSet: [], boundaryMode: "hard" } as const

const MakePlan = Action.make("fix/MakePlan", {
  payload: { issue: Schema.String },
  success: Schema.String,
  idempotencyKey: (input) => JSON.stringify(input),
  fileBoundary: noFiles,
  implementationVersion: "v1"
})

const RunTests = Action.make("fix/RunTests", {
  payload: { plan: Schema.String, testFile: Schema.String, reporter: Schema.String },
  success: Schema.String,
  error: Schema.String,
  idempotencyKey: (input) => JSON.stringify(input),
  fileBoundary: ({ testFile }) => ({
    readSet: [{ path: testFile, digest: digestOf(testFile) }],
    writeSet: [],
    boundaryMode: "hard"
  }),
  implementationVersion: "v1"
})

const then = Plan.Node.bindPlanned

const Fix = Flow.make("fix/Fix", {
  payload: { issue: Schema.String },
  success: Schema.String,
  body: (input) =>
    MakePlan.call(input).pipe(
      then((plan) => RunTests.call({ plan, testFile: "math.test.mjs", reporter: "spec" }))
    )
})`

export const fixSource = `import { Action, Flow, Plan } from "@smthrs/flows"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import * as Schema from "effect/Schema"

const digestOf = (file: string) =>
  createHash("sha256").update(readFileSync(resolve("workspace", file))).digest("hex")

${fixDefinition}

export default Fix`

export const landingCopy = {
  title: "Smithers 1.0",
  eyebrow: "Durable flows with a build system's cache",
  headline: "Smithers 1.0",
  tagline: "Edit a coding-agent flow and reuse eligible completed steps whose inputs and files did not change. Plan before paying, resume after a crash, and prove CI speedups at the Linux syscall boundary.",
  sdk: {
    label: "SDK quickstart",
    filename: "fix.ts",
    code: `import { Action, Flow, Graph, Interpreter, Plan } from "@smthrs/flows"
import { NodeRuntime } from "@smthrs/platform-node"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const workspaceRoot = resolve("workspace")
const digestOf = (file: string) =>
  createHash("sha256").update(readFileSync(resolve(workspaceRoot, file))).digest("hex")

${fixDefinition}

const input = { issue: process.env.ISSUE ?? "#42" }
const planned = Graph.nodes(Graph.build(Fix, input))
  .flatMap((n) => (n.ast._tag === "ActionCall" ? [n.ast.action] : []))
if (process.argv.includes("--plan")) {
  for (const step of planned) console.log(\`will run  \${step}\`)
  console.log(\`\${planned.length} steps planned. Nothing has run.\`)
  process.exit(0)
}

let ran = 0
const record = (step: string) => { ran++; console.log(\`ran       \${step}\`) }
const nodeMajor = \`node@\${process.versions.node.split(".")[0]}\`

const flows = Interpreter.layer(Fix).pipe(
  Layer.provideMerge(MakePlan.toLayer(({ issue }) => Effect.sync(() => { record("fix/MakePlan"); return \`plan for \${issue}\` }), { implementationVersion: "v1" })),
  Layer.provideMerge(RunTests.toLayer(({ plan, testFile, reporter }) => Effect.suspend(() => {
    record("fix/RunTests")
    const run = spawnSync(process.execPath, ["--test", \`--test-reporter=\${reporter}\`, resolve(workspaceRoot, testFile)], { encoding: "utf8" })
    if (run.status !== 0) return Effect.fail(\`node --test \${testFile} failed (exit \${run.status}):\\n\${\`\${run.stdout}\${run.stderr}\`.trim()}\`)
    return Effect.succeed(\`\${testFile} passed (\${reporter}): \${plan}\`)
  }), { implementationVersion: "v1" })),
  Layer.provideMerge(Action.layerImplementations),
  Layer.provideMerge(Action.layerCacheEnvironment({ layers: [nodeMajor, "fix@1"], capabilities: {} }))
)

const host = NodeRuntime.layerHost({ filename: \`\${workspaceRoot}/.flows/engine.db\`, workspaceRoot, owner: { hostId: "fix" } }, flows)
const result = await Effect.runPromise(Fix.execute(input).pipe(Effect.provide(host), Effect.provideService(References.MinimumLogLevel, "Warning"), Effect.scoped))
console.log(\`result    \${result}\`)
console.log(\`\${ran} of \${planned.length} steps ran\`)`,
    note: "First two steps of the canonical fix.ts walkthrough (Node 22.19+). Install @smthrs/platform-node@1.0.0-rc.29 @smthrs/flows@1.0.0-rc.29 effect@4.1.1, add workspace/math.test.mjs, then follow the guide to append WriteReport (1 of 3 steps ran) and verify red invalidation.",
    href: "https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/docs/guides/change-a-flow-and-keep-the-work.md"
  },
  ci: {
    label: "smithers-ci",
    filename: "Linux shell",
    code: "npx --yes smithers-ci@1.0.0-rc.29 --commits 10",
    note: "Free local and self-hosted CI with no signup. Use a trusted TypeScript checkout and history on Linux with working bubblewrap, Git and Node.js 26.15.1+. Allow at least 11 first-parent commits for one warmup and ten measurements. Check job coverage and agreement before comparing times.",
    href: "https://ci.smithers.sh/docs/getting-started/quickstart"
  },
  docs: { label: "Docs", href: "/docs/installation/" },
  source: { label: "Source", href: "https://github.com/smithersai/smithers" }
}
