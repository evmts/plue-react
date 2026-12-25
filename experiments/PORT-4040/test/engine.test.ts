/** The same adapter on the published engine: services, overlapping steps and a killed process. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

const experiment = new URL("../", import.meta.url)
const register = new URL("src/register.ts", experiment).href

const flow = `
import { Action, Flow, Interpreter, Plan } from "@smthrs/flows"
import { NodeRuntime } from "@smthrs/platform-node"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { make } from ${JSON.stringify(new URL("src/CodeTrace.ts", experiment).href)}
import { left, right } from "./sides.ts"

const trace = make({ file: "traces.log" })
class Greeting extends Context.Service<Greeting, { readonly word: string }>()("test/Greeting") {}
const step = { payload: { n: Schema.Finite }, success: Schema.String, fileBoundary: { readSet: [], writeSet: [], boundaryMode: "hard" } } as const
const say = (line: string) => Effect.sync(() => process.stdout.write("ran " + line + "\\n"))

const A = trace.action("t/A", step, ({ n }) => Effect.gen(function*() { yield* say("A"); yield* Effect.sleep(50); return left(n) }))
const B = trace.action("t/B", step, ({ n }) => Effect.gen(function*() { yield* say("B"); yield* Effect.sleep(50); return right(n) }))
const C = trace.action("t/C", step, (({ n }: { readonly n: number }) => Effect.gen(function*() {
  yield* say("C")
  if (process.env["KILL"] !== undefined) process.kill(process.pid, "SIGKILL")
  return (yield* Greeting).word + n
})) as never)

const T = Flow.make("t/T", {
  payload: { n: Schema.Finite },
  success: Schema.String,
  body: (input) => Plan.Node.all([A.action.call(input), B.action.call(input)]).pipe(Plan.Node.bindPlanned(() => C.action.call(input)))
})
const flows = Interpreter.layer(T).pipe(
  Layer.provideMerge(Layer.mergeAll(A.layer, B.layer, C.layer)),
  Layer.provideMerge(Layer.succeed(Greeting, { word: "hello" })),
  Layer.provideMerge(Action.layerImplementations),
  Layer.provideMerge(Action.layerCacheEnvironment({ layers: ["node"], capabilities: {} }))
)
const host = NodeRuntime.layerHost({ filename: ".flows/engine.db", workspaceRoot: process.cwd(), owner: { hostId: "t" } }, flows as never)
const result = await Effect.runPromise(T.execute({ n: Number(process.env["N"] ?? 1) }).pipe(Effect.provide(host), Effect.provideService(References.MinimumLogLevel, "Error"), Effect.scoped) as Effect.Effect<string>)
console.log("result " + result)
for (const [name, why] of trace.explained) console.log("why " + name + " " + why)
`

const app = () => {
  const directory = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "code-trace-engine-"))
  symlinkSync(new URL("node_modules", experiment), join(directory, "node_modules"))
  writeFileSync(join(directory, "package.json"), `{"type":"module"}`)
  writeFileSync(join(directory, "flow.ts"), flow)
  writeFileSync(join(directory, "sides.ts"), "export const left = (n: number) => `l${n}`\nexport const right = (n: number) => `r${n}`\n")
  const run = (env: Record<string, string> = {}) => {
    const done = spawnSync(process.execPath, ["--import", register, "flow.ts"], { cwd: directory, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1", ...env } })
    return { ...done, ran: [...done.stdout.matchAll(/^ran (\w)/gm)].map((match) => match[1]).sort(), result: /^result (.*)$/m.exec(done.stdout)?.[1] }
  }
  const edit = (file: string, from: string, to: string): void => {
    const text = readFileSync(join(directory, file), "utf8")
    assert.ok(text.includes(from))
    writeFileSync(join(directory, file), text.replace(from, to))
  }
  return { run, edit }
}

test("a service built outside the step counts as part of it", () => {
  const { run, edit } = app()
  const first = run()
  assert.equal(first.result, "hello1", first.stderr)
  assert.deepEqual(first.ran, ["A", "B", "C"])
  assert.match(first.stdout, /why t\/C .*service test\/Greeting/)
  assert.deepEqual(run().ran, [])
  edit("flow.ts", `word: "hello"`, `word: "bye"`)
  const second = run()
  assert.equal(second.result, "bye1")
  assert.deepEqual(second.ran, ["C"], "A and B do not use the service")
})

test("steps that overlap never hide an edit from each other", () => {
  const { run, edit } = app()
  assert.deepEqual(run().ran, ["A", "B", "C"])
  edit("sides.ts", "`r${n}`", "`R${n}`")
  const second = run()
  assert.equal(second.status, 0, second.stderr)
  assert.ok(second.ran.includes("B"))
})

test("after a kill, finished steps keep their results and an edited one runs again", () => {
  const { run, edit } = app()
  const killed = run({ KILL: "1" })
  assert.equal(killed.signal, "SIGKILL")
  const resumed = run()
  assert.equal(resumed.result, "hello1", resumed.stderr)
  assert.deepEqual(resumed.ran, ["C"])
  assert.equal(run({ KILL: "1", N: "2" }).signal, "SIGKILL")
  edit("sides.ts", "`l${n}`", "`L${n}`")
  const edited = run({ N: "2" })
  assert.equal(edited.result, "hello2", edited.stderr)
  assert.ok(edited.ran.includes("A") && edited.ran.includes("C"))
})
