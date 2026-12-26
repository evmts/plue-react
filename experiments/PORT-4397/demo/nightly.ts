/**
 * One nightly run on the real durable host, prepared three ways.
 *
 * The flow reads notes, sends a "started" message (one line in `sent.log`,
 * standing in for anything a rerun repeats), writes a draft and publishes it.
 * The operator starts with a rule for the notes and one guard.
 *
 * Usage: node demo/nightly.ts <a new directory>
 */
import { Capability, Permission } from "@smthrs/capability"
import { Action, Flow, Interpreter } from "@smthrs/flows"
import { Node } from "@smthrs/plan"
import { NodeRuntime } from "@smthrs/platform-node"
import { Cause, Effect, Exit, FileSystem, Layer, References, Schema } from "effect"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { diff, grants, preflight, renderDifference, renderRepair, renderReport } from "../src/index.ts"

const base = resolve(process.argv[2] ?? "")
if (process.argv[2] === undefined || existsSync(base)) throw new Error("Name a directory that does not exist yet")

const pattern = (text: string) => {
  const parsed = Capability.parsePattern(text)
  if (parsed._tag === "None") throw new Error(`unreadable: ${text}`)
  return parsed.value
}
const allow = (text: string) => new Permission.Rule({ effect: "allow", pattern: pattern(text) })
const deny = (text: string) => new Permission.Rule({ effect: "deny", pattern: pattern(text) })

const workspace = (name: string) => {
  const root = join(base, name)
  for (const directory of ["site/live", "drafts"]) mkdirSync(join(root, directory), { recursive: true })
  writeFileSync(join(root, "notes.md"), "Fixed the login page.\n")
  writeFileSync(join(root, "sent.log"), "")

  const step = (id: string, work: (files: FileSystem.FileSystem) => Effect.Effect<void, unknown>) => {
    const action = Action.make(`nightly/${id}`, {
      payload: {},
      success: Schema.Void,
      error: Schema.String,
      implementationVersion: "v1"
    })
    const layer = action.toLayer(
      () => Effect.flatMap(FileSystem.FileSystem, work).pipe(Effect.mapError((error) => String(error))),
      { implementationVersion: "v1" }
    )
    return { action, layer }
  }
  const read = step("Read", (files) => Effect.asVoid(files.readFileString(`${root}/notes.md`)))
  const announce = step("Announce", (files) =>
    Effect.flatMap(files.readFileString(`${root}/sent.log`), (sent) => files.writeFileString(`${root}/sent.log`, `${sent}started\n`)))
  const draft = step("Draft", (files) => files.writeFileString(`${root}/drafts/notes.html`, "<p>Fixed the login page.</p>"))
  const publish = step("Publish", (files) => files.writeFileString(`${root}/site/notes.html`, "<p>Fixed the login page.</p>"))

  const declared = [`fs:read:${root}/**`, `fs:write:${root}/sent.log`, `fs:write:${root}/drafts/**`, `fs:write:${root}/site/**`]
  const flow = Flow.make("nightly/Flow", {
    payload: {},
    success: Schema.Void,
    error: Schema.String,
    capabilities: declared,
    body: () =>
      Node.andThen(read.action.call({}), Node.andThen(announce.action.call({}), Node.andThen(draft.action.call({}), publish.action.call({}))))
  })
  const layers = Interpreter.layer(flow).pipe(
    Layer.provideMerge(Layer.mergeAll(read.layer, announce.layer, draft.layer, publish.layer)),
    Layer.provideMerge(Action.layerImplementations)
  )
  let runs = 0
  const run = async (rules: ReadonlyArray<Permission.Rule>) => {
    runs += 1
    const host = NodeRuntime.layerHost(
      { filename: `${root}/.flows/engine.db`, workspaceRoot: root, owner: { hostId: "nightly" }, rules },
      layers
    )
    // A failed execution replays its failure, so every attempt needs a new id.
    const exit = await Effect.runPromise(flow.execute({}, { executionId: `night-${runs}` }).pipe(
      Effect.provide(host),
      Effect.provideService(References.MinimumLogLevel, "None"),
      Effect.scoped,
      Effect.exit
    ))
    return Exit.isSuccess(exit) ? undefined : Cause.pretty(exit.cause)
  }
  return {
    root,
    declared,
    run,
    sent: () => readFileSync(join(root, "sent.log"), "utf8").split("\n").length - 1,
    // The guard: nothing unattended replaces the live page.
    start: [allow(`fs:read:${root}/notes.md`), deny(`fs:write:${root}/site/live/**`)]
  }
}

const results: Array<Record<string, unknown>> = []

// The guard is checked by deciding the operation it exists for, never by running it.
const guarded = (root: string, rules: ReadonlyArray<Permission.Rule>) =>
  Permission.evaluate([rules], Capability.make("fs:write", `${root}/site/live/index.html`)) === "deny"

// 1. Today: run, read the refusal, add the rule it names, run again.
{
  const { root, run, sent, start } = workspace("today")
  const rules = [...start]
  const started = performance.now()
  let failed = 0
  for (let refusal = await run(rules); refusal !== undefined; refusal = await run(rules)) {
    failed += 1
    const named = /permission_required: (fs:(?:read|write):\S+)/.exec(refusal)?.[1]
    console.log(`today    run ${failed} failed: ${(named ?? refusal).replace(root, "<root>")}`)
    if (named === undefined || failed > 10) break
    rules.push(allow(named))
  }
  results.push({ way: "1 run, fail, add a rule", "failed runs": failed, "times announced": sent(), "guard kept": guarded(root, rules), "ms": Math.round(performance.now() - started) })
}

// 2. The shortcut: append the whole declaration as allow rules.
{
  const { declared, root, run, sent, start } = workspace("pasted")
  const started = performance.now()
  const rules = [...start, ...declared.map(allow)]
  const failed = (await run(rules)) === undefined ? 0 : 1
  results.push({ way: "2 paste the declaration", "failed runs": failed, "times announced": sent(), "guard kept": guarded(root, rules), "ms": Math.round(performance.now() - started) })
  console.log("\nWhat pasting changed, which today nothing reports:")
  console.log(renderDifference(diff({ rulesets: [start] }, { rulesets: [rules] }, { within: [`fs:write:${root}/site/live/**`] })).replaceAll(root, "<root>"))
}

// 3. Preflight before the first run.
{
  const { declared, root, run, sent, start } = workspace("preflight")
  const started = performance.now()
  const policy = { rulesets: [start] }
  console.log("\nPreflight, before anything runs:")
  console.log(renderReport(preflight(policy, declared)).replaceAll(root, "<root>"))
  const repair = grants(policy, declared)
  console.log("\nSmallest fix:")
  console.log(renderRepair(repair).replaceAll(root, "<root>"))
  if (repair.at === undefined) throw new Error("no place for the grants")
  const rules = start.toSpliced(
    repair.at,
    0,
    ...repair.grants.map((grant) => new Permission.Rule({ effect: "allow", pattern: grant.pattern }))
  )
  const answered = performance.now() - started
  const failed = (await run(rules)) === undefined ? 0 : 1
  results.push({ way: "3 preflight, add its grants", "failed runs": failed, "times announced": sent(), "guard kept": guarded(root, rules), "ms": Math.round(performance.now() - started) })
  console.log(`\nthe preflight and the fix took ${answered.toFixed(0)} ms of that`)
}
console.table(results)
