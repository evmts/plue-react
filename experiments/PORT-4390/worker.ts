/**
 * Runs scenarios through one version of the agent loop. The version is
 * whatever `LOOP_ROOT` resolves `@smthrs/agent` to: a checkout's
 * `packages/smithers/agent/regression`, or a directory with a release
 * installed from npm. One JSON scenario per input line, one trace per output line.
 *
 * As in the package's own suite, only the model, its route and the flows are
 * scripted; the loop, the sandbox, the call boundary, the output schema and
 * the in-memory engine are the version's own.
 */
import { realpathSync } from "node:fs"
import { createInterface } from "node:readline"
// The benchmark's counting build reports which edited places a run evaluated; everything before the first run is loading.
const hits: Set<number> = (globalThis as any).__hits = new Set<number>()

import { type Json, reply, type Scenario, sha } from "./scenario.ts"

const root = process.env["LOOP_ROOT"]!
const places = [root, realpathSync(`${root}/node_modules/@smthrs/agent`)]
const load = async (name: string): Promise<any> => {
  for (const place of places) {
    let path: string
    try { path = Bun.resolveSync(name, place) } catch { continue }
    return import(path)
  }
  return undefined
}
const [agent, harness, flows, engine, model, registry, plan, std, effect, digest, secure, hex, crypto] = await Promise.all([
  "@smthrs/agent", "@smthrs/harness", "@smthrs/flow", "@smthrs/engine", "@smthrs/model", "@smthrs/registry", "@smthrs/plan", "@smthrs/std",
  "effect", "effect/crypto/Digest", "effect/crypto/SecureRandom", "effect/encoding/Hex", "effect/Crypto"
].map(load))
const { Cause, Deferred, Effect, Exit, Layer, Option, Schema, Scope, Stream } = effect

/** Bytes and digests from the platform, under the service each Effect release names. */
const platformDigest = (algorithm: any, data: Uint8Array) =>
  Effect.promise(() => globalThis.crypto.subtle.digest(algorithm.name ?? algorithm, data.slice().buffer as ArrayBuffer)).pipe(Effect.map((buffer: ArrayBuffer) => new Uint8Array(buffer)))
const hostCrypto = digest === undefined
  ? Layer.succeed(crypto.Crypto, crypto.make({ randomBytes: (size: number) => globalThis.crypto.getRandomValues(new Uint8Array(size)), digest: platformDigest }))
  : Layer.merge(
    Layer.succeed(digest.Digest, digest.Digest.of({
      digest: platformDigest,
      digestHex(this: any, algorithm: any, data: Uint8Array) { return Effect.map(this.digest(algorithm, data), hex.encode) }
    })),
    secure.layerWebCrypto
  )

const prepared = {
  routeId: "loopdiff", protocolId: "loopdiff", method: "POST", url: "https://example.invalid/v1/messages",
  publicHeaders: { "content-type": "application/json" }, body: new TextEncoder().encode("{}"), bodyText: "{}"
}
const Loose = Schema.Record(Schema.String, Schema.Unknown)
const reads = { reads: ["/**"], writes: [], mode: "hermetic", onConflict: "serialize", tier: "sealed" }
const writes = { reads: [], writes: ["/**"], mode: "hermetic", onConflict: "serialize", tier: "irreversible" }

/** Where the workspace is: the recorded runs' own path, so their commands mean what they meant. */
const workspace = "/testbed"
/** A checkpoint is a directory inside it, as `@smthrs/std` lays one out. */
const pinnedAt = (id: string): string => `${workspace}/.checkpoints/${id}`

/** A small workspace, or a recorded run's own answers: the same call in the same place always gets the same answer. */
const makeWorld = (scenario: Scenario) => {
  const calls: Array<string> = []
  const tree = new Map([["src/cart.py", "total = a - b"], ["src/tax.py", "round(rate)"], ["tests/test_cart.py", "assert total == 3"]])
  const pins = new Map<string, Map<string, string>>()
  pins.set("base", new Map(tree))
  const left = [...(scenario.tape?.answers ?? [])]
  let recordedTree = scenario.tape?.opened ?? ""
  let served = 0

  const respond = (flow: string, input: Json, at: string | undefined): { readonly value?: any; readonly failure?: string } => {
    if (scenario.tape !== undefined) {
      const wanted = JSON.stringify(input)
      const exact = left.findIndex((answer) => answer.flow === flow && JSON.stringify(answer.input) === wanted)
      const place = exact < 0 ? left.findIndex((answer) => answer.flow === flow) : exact
      if (place < 0) return { value: { output: "nothing recorded" } }
      const [answer] = left.splice(place, 1)
      if (answer!.tree !== undefined) recordedTree = answer!.tree
      return answer!.ok ? { value: answer!.value } : { failure: answer!.message ?? "recorded failure" }
    }
    const view = at === undefined ? tree : pins.get(at) ?? tree
    const fields = input as { readonly [key: string]: any }
    const file = String(fields["path"]).replace(`${workspace}/`, "")
    switch (flow) {
      case "read":
        return typeof fields["path"] === "string" ? { value: { content: view.get(file) ?? "" } } : { failure: "read needs a path" }
      case "edit":
        tree.set(file, `${fields["text"]} total = a + b`)
        return { value: { hunk: `+ ${fields["text"]}` } }
      case "fetch":
        return { failure: `no route to ${fields["url"]}` }
      case "dump":
        return { value: { stdout: Array.from({ length: fields["lines"] }, (_, line) => `mkdump.${line}z recorded output`).join("\n") } }
      default: {
        const command = String(fields["command"])
        served++
        if (command.startsWith("sed")) {
          tree.set("src/cart.py", `${tree.get("src/cart.py")} # sed`)
          return { value: { exitCode: 0, stdout: "", mutated: true } }
        }
        if (command.includes("test_missing")) return { value: { exitCode: 4, stdout: "no tests ran", invalidProbe: { reason: "no-tests", message: "the named test does not exist" } } }
        if (!command.includes("pytest")) return { value: { exitCode: command.startsWith("grep") ? 1 : 0, stdout: [...view.keys()].join("\n") } }
        const passes = command.includes("test_tax") ? view.get("src/tax.py") !== "round(rate)" : view.get("src/cart.py")!.includes("a + b")
        return { value: { exitCode: passes ? 0 : 1, stdout: passes ? "1 passed" : `1 failed mkrun${served}z` } }
      }
    }
  }
  const treeDigest = (): string => scenario.tape === undefined ? sha(JSON.stringify([...tree])) : recordedTree
  return {
    calls,
    respond: (flow: string, given: Json, at: string | undefined) => {
      // The boundary pointed the call at the checkpoint's directory; the script answers by the name the cell used.
      const input = at === undefined ? given : JSON.parse(JSON.stringify(given).replaceAll(pinnedAt(at), workspace)) as Json
      const answered = respond(flow, input, at)
      calls.push(`${flow} ${JSON.stringify(input)}${at === undefined ? "" : ` at ${pins.has(at) && at !== "base" ? "pin" : at}`} -> ${answered.failure === undefined ? `exit ${answered.value.exitCode ?? "-"}` : "failed"}`)
      return answered
    },
    observe: Effect.sync(() => ({ digest: treeDigest(), paths: 3, complete: true })),
    checkpoints: {
      capture: (id: string) => Effect.sync(() => {
        if (!pins.has(id)) pins.set(id, new Map(tree))
        return new std.Checkpoints.Snapshot({ id, ref: sha(id) })
      }),
      materialize: (id: string, use: (tree: any) => any) => use({ id, host: pinnedAt(id), guest: pinnedAt(id), root: workspace, guestRoot: workspace })
    }
  }
}

const flowNames = ["bash", "read", "edit", "fetch", "dump"]
const describe: { readonly [flow: string]: string } = {
  bash: "Run a command and report its exit status.", read: "Read one file.", edit: "Change one file.", fetch: "Fetch a page.", dump: "Print many lines."
}

const Review = Schema.Struct({ approved: Schema.Boolean, issues: Schema.Array(Schema.String) })
const Reviewer = agent.AgentAction.make("loopdiff/Reviewer", {
  payload: { task: Schema.String }, output: Review, seat: "anthropic:scripted", system: ["You work in a small repository."],
  prompt: ({ task }: { readonly task: string }) => task
})
const ReviewFlow = flows.Flow.make("loopdiff/Review", {
  payload: { task: Schema.String }, success: Review, error: agent.AgentAction.AgentFailure,
  body: ({ task }: { readonly task: string }) => Reviewer.call({ task })
})
const DriveFlow = flows.Flow.make("loopdiff/Drive", {
  payload: {}, success: Schema.Unknown, error: Schema.Unknown, body: () => plan.Node.succeed(undefined)
})
// eslint-disable-next-line no-restricted-syntax -- scripted offline runs have no approved envelope
const policy = Layer.mergeAll(agent.QuotaPolicy.layerUnclassified(), agent.Budget.layerUnbounded(), agent.ScriptedJudge.layer)
const emptyRegistry = registry.Registry.makeNoop({
  list: () => Effect.succeed([]), visible: () => Effect.succeed([]), getOption: () => Effect.succeed(Option.none())
})

/** The sandbox is built once and shared, as a real host shares it; every run still opens its own realm. */
const defaults = await Effect.runPromise(Layer.buildWithScope(agent.Agent.layerDefaults, Scope.makeUnsafe()))

const messageText = (message: any): string => typeof message.content === "string" ? message.content : message.content.flatMap((part: any) => part.type === "text" ? [part.text] : []).join("")

/** Runs one scenario and returns everything a person or a bill could notice. */
export const drive = async (scenario: Scenario) => {
  const world = makeWorld(scenario)
  const requests: Array<{ readonly system: string; readonly messages: ReadonlyArray<string> }> = []
  const events: Array<any> = []
  const scripted = model.Model.make({
    stream: (request: any) => Stream.suspend(() => {
      const index = requests.length
      requests.push({ system: request.system.map((part: any) => part.text).join("\n"), messages: request.messages.map(messageText) })
      const id = `cell-${index}`
      const { ModelEvent } = model.ModelEvent
      return Stream.fromIterable([
        ModelEvent.TextStart({ type: "text-start", id }),
        ModelEvent.TextDelta({ type: "text-delta", id, text: reply(scenario, index) }),
        ModelEvent.TextEnd({ type: "text-end", id }),
        ModelEvent.Settle({ type: "settle", stopReason: "stop" })
      ])
    })
  })
  const seat = agent.Seat.make({ id: "anthropic:scripted", modelId: "scripted", model: scripted, route: { prepare: () => Effect.succeed(prepared) }, contextWindowTokens: 200_000 })
  const names = scenario.tape === undefined ? flowNames : [...new Set(scenario.tape.answers.map((answer) => answer.flow))].sort()
  const sources = [harness.FlowBinding.source("loopdiff", names.map((name) => {
    const isWrite = name === "edit" || name === "write" || name === "apply_patch"
    return harness.FlowBinding.make({
      flow: { capabilities: [], name, description: describe[name] ?? `The host's ${name} flow.`, input: Loose, output: Loose, effects: isWrite ? writes : name === "bash" ? { ...reads, tier: "irreversible" } : reads },
      publicError: (error: any) => error.said,
      handler: (input: Json, call: any) => Effect.suspend(() => {
        const answered = world.respond(name, input, call.at)
        return answered.failure === undefined ? Effect.succeed(answered.value) : Effect.fail({ said: answered.failure })
      })
    })
  }))]
  // Provided only where the scenario's host has them, as a real composition would.
  let host: any = Layer.empty
  if (scenario.host.observes) host = Layer.merge(host, Layer.succeed(agent.WorkspaceObservation.Observer, { observe: world.observe }))
  if (scenario.host.pins) host = Layer.merge(host, Layer.succeed(std.Checkpoints.Checkpoints, world.checkpoints))

  const typed = () => ReviewFlow.execute({ task: scenario.task }, { executionId: "loopdiff" }).pipe(
    Effect.provide(Layer.mergeAll(Reviewer.layer, flows.Interpreter.layer(ReviewFlow)).pipe(
      Layer.provideMerge(agent.AgentAction.layerHost({ registry: emptyRegistry, limits: { calls: 64 }, capabilityEnvelope: [], maxFrames: scenario.host.maxFrames, flows: sources })),
      Layer.provideMerge(agent.SeatResolver.layer({ resolve: () => Effect.succeed(seat) })),
      Layer.provideMerge(Layer.merge(agent.Agent.layer, Layer.succeedContext(defaults))),
      Layer.provideMerge(policy), Layer.provideMerge(host), Layer.provideMerge(flows.Action.layerImplementations),
      Layer.provideMerge(engine.FlowEngine.layerMemory), Layer.provideMerge(hostCrypto)
    )),
    Effect.exit
  )
  const direct = () => Effect.gen(function*(): any {
    const runtime: any = yield* flows.FlowRuntime.FlowRuntime
    const scope: any = yield* Effect.scope
    const settled = Deferred.makeUnsafe()
    const body = Effect.gen(function*(): any {
      const service: any = yield* agent.Agent.Agent
      yield* service.run({
        session: "loopdiff", seat, prompt: scenario.task, registry: emptyRegistry, capabilityEnvelope: [], flows: sources, limits: { calls: 64 },
        maxFrames: scenario.host.maxFrames, approvalChannel: scenario.host.approvals,
        ...(scenario.host.readOnlyCap === 0 ? {} : { readOnlyCap: scenario.host.readOnlyCap })
      }).pipe(
        Stream.runForEach((event: any) => Effect.sync(() => { events.push(event) })),
        Effect.provide(host),
        Effect.provideContext(defaults)
      )
      const resolved = events.findLast((event) => event._tag === "resolved")
      return resolved === undefined ? yield* Effect.fail({ _tag: "NoAnswer" }) : messageText(resolved.message)
    }).pipe(Effect.provide(agent.Agent.layer), Effect.provide(policy))
    yield* runtime.register(DriveFlow, () => Effect.onExit(body, (exit: any) => Effect.asVoid(Deferred.succeed(settled, exit)))).pipe(Scope.provide(scope))
    yield* runtime.execute(DriveFlow, { executionId: "loopdiff", payload: {}, discard: true })
    return yield* Deferred.await(settled)
  }).pipe(Effect.provide(Layer.merge(engine.FlowEngine.layerMemory, hostCrypto)), Effect.scoped)

  const exit: any = await Effect.runPromise(scenario.entry === "typed" ? typed() : direct())
  // A run waiting for a person leaves its execution interrupted, not failed.
  const failure = Exit.isSuccess(exit) ? undefined : Cause.hasInterrupts(exit.cause) ? { _tag: "waiting for a person" } : Cause.squash(exit.cause)
  if (process.env["LOOP_DEBUG"] !== undefined && failure !== undefined) process.stderr.write(`${scenario.id} ${Cause.pretty(exit.cause)}\n`)
  return {
    id: scenario.id,
    outcome: failure === undefined ? { answer: exit.value ?? null } : { failure: `${failure._tag ?? failure.name ?? "defect"}${failure.code === undefined ? "" : `:${failure.code}`}` },
    calls: world.calls,
    requests,
    /** The rows a host would have written for this run, from a version that exports how. */
    journal: () => agent.AgentSession.tracer === undefined ? [] : events.map(agent.AgentSession.tracer()).filter((row) => row !== undefined),
    events: events.map((event) => event._tag === "model-requested" ? { _tag: event._tag } : event)
  }
}

if (import.meta.main) {
  // The loop logs each abandoned run; the protocol owns stdout.
  console.log = () => {}
  console.error = () => {}
  const { project } = await import("./trace.ts")
  const loading = [...hits]
  for await (const line of createInterface({ input: process.stdin })) {
    const { raw, scenario } = JSON.parse(line) as { readonly scenario?: Scenario; readonly raw?: boolean }
    if (scenario === undefined) {
      // The event kinds this version can report: `UnresolvedDemanded` is `unresolved-demanded`.
      const tags = Object.keys(harness.AgentEvent).filter((name) => /^[A-Z]/.test(name)).map((name) => name.replace(/(?!^)[A-Z]/g, "-$&").toLowerCase())
      process.stdout.write(`${JSON.stringify({ tags, loading })}\n`)
      continue
    }
    let answer: object
    hits.clear()
    try {
      const ran = await drive(scenario)
      answer = { ...project(ran), ...(raw === true ? { raw: { requests: ran.requests, journal: ran.journal() } } : {}), ...(hits.size === 0 ? {} : { hits: [...hits] }) }
    } catch (error) {
      answer = { id: scenario.id, crashed: String(error).slice(0, 400) }
    }
    process.stdout.write(`${JSON.stringify(answer)}\n`)
  }
}
