/**
 * The real file and shell flows, from the published `@smthrs/agent` and
 * `@smthrs/std`, on a real directory, behind a remote sandbox's waits.
 *
 * The rest of the suite fakes the flows so that a stale answer is easy to see.
 * This one checks that the declarations, inputs and answers of the real ones
 * fit the same rules.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as StandardFlows from "@smthrs/agent/StandardFlows"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import * as Machine from "../lab/machine.ts"
import * as Lab from "../lab/run.ts"
import * as Time from "../lab/time.ts"

const scratch = fileURLToPath(new URL("../.work", import.meta.url))

const workspace = () => {
  const root = mkdtempSync(join(scratch, "tree-"))
  mkdirSync(join(root, "src"))
  writeFileSync(join(root, "src/session.py"), "TIMEOUT = 30\n\ndef open_session():\n    return TIMEOUT\n")
  writeFileSync(join(root, "src/config.py"), "def load():\n    return {\"timeout\": 5}\n")
  writeFileSync(join(root, "src/clock.py"), "def now():\n    return 0\n")
  return root
}

const cells = (root: string) => [
  `const root = ${JSON.stringify(root)}
const found = await ctx.call("grep", { pattern: "timeout", root, ignoreCase: true })
const paths = [...new Set(found.matches.map((match) => match.file))].sort()
const files = await Promise.all(paths.map((path) => ctx.call("read", { path: path.startsWith("/") ? path : root + "/" + path })))
const gone = await ctx.call("read", { path: root + "/src/missing.py" })
console.log(JSON.stringify([paths, files, gone.ok]).replaceAll(root, "."))`,
  `const changed = await ctx.call("edit", { path: root + "/src/session.py", oldString: "TIMEOUT = 30", newString: "TIMEOUT = 5" })
const after = await ctx.call("read", { path: root + "/src/session.py" })
const ran = await ctx.call("bash", { mode: "unhermetic", command: "printf 'STEP = 1\\n' >> src/clock.py; wc -l src/clock.py", cwd: root })
const clock = await ctx.call("read", { path: root + "/src/clock.py" })
console.log(JSON.stringify([changed.ok, after, ran.stdout, clock]).replaceAll(root, "."))`,
  `ctx.done(JSON.stringify([after.content, clock.content]))`
]

const drive = (arm: Lab.Arm, root: string) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const services = yield* Effect.context<NodeServices.NodeServices>()
    const files = yield* StandardFlows.filesystem(services, undefined, { remote: true }).bindings()
    const shell = yield* StandardFlows.shell(services).bindings()
    const time = Time.real(1 / 100)
    const machine = Machine.make({ latency: Machine.remote, time })
    const outcome = yield* Effect.promise(() =>
      Lab.run({
        arm,
        machine,
        time,
        bindings: [...files, ...shell],
        replies: cells(root).map((cell) => Lab.reply(cell, undefined, "Then I will compare the two. ".repeat(20))),
        pace: { thinkMs: 500, tokensPerSecond: 60 },
        beforeEnd: Machine.idle(machine),
        remoteTree: true,
        policy: { exclusiveTree: true }
      })
    )
    return { outcome, machine }
  }).pipe(Effect.provide(NodeServices.layer))))

test("real reads, searches, an edit and a command answer the same, and sooner", async () => {
  const plainRoot = workspace()
  const plain = await drive("original", plainRoot)
  const aheadRoot = workspace()
  const ahead = await drive("runahead", aheadRoot)
  // The two runs worked in two directories; nothing else may differ.
  const prints = (outcome: Lab.Outcome) =>
    outcome.events.flatMap((event) => event._tag === "cell-printed" ? [event.text] : [])
  const answers = (outcome: Lab.Outcome, root: string) =>
    outcome.calls.map((call) => {
      const [flow, , result] = JSON.parse(call.replaceAll(root, "."))
      return [flow, result]
    })
  assert.equal(plain.outcome.failure, undefined)
  assert.deepEqual(prints(ahead.outcome), prints(plain.outcome))
  assert.deepEqual(answers(ahead.outcome, aheadRoot), answers(plain.outcome, plainRoot))
  assert.match(prints(ahead.outcome)[1]!, /TIMEOUT = 5/)
  assert.match(prints(ahead.outcome)[1]!, /STEP = 1/)
  assert.equal(readFileSync(join(aheadRoot, "src/session.py"), "utf8").startsWith("TIMEOUT = 5"), true)
  assert.ok(ahead.outcome.report.claimed! >= 3, JSON.stringify(ahead.outcome.report))
  assert.equal(ahead.outcome.report.diverged, 0)
  assert.equal(ahead.machine.served.filter((request) => request.early).every((request) =>
    ["read", "grep"].includes(request.flow)
  ), true)
})
