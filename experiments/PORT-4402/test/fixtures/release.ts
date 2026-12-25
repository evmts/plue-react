/**
 * The run both hosts share: a release pipeline whose steps leave evidence.
 *
 * Every body appends one line to an effects log outside either database, so
 * "how often did this step really run, and where" is read from the world and
 * not from the engine's own account. `Draft` and `Review` answer with a random
 * value, as a model call does: running one again is visible in the result.
 */
import { Action, Flow, Interpreter, Sleep, WaitFor } from "@smthrs/flow"
import * as CacheEnvironment from "@smthrs/flow/CacheEnvironment"
import { Node } from "@smthrs/plan"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { appendFileSync, existsSync, readFileSync } from "node:fs"

export const steps = ["gather", "draft", "review", "announce", "publish", "summary"] as const

const Text = { payload: { input: Schema.String }, success: Schema.String }
/**
 * Declared as shareable as a step can be: hermetic, keyed by its input, and
 * reusable by other runs. A host that states its cache environment gets that;
 * any other keeps results to their own run.
 */
const sealed = <const Name extends string>(name: Name) =>
  CacheEnvironment.withCache(
    Action.make(`release/${name}`, {
      ...Text,
      tier: "sealed",
      implementationVersion: "1",
      idempotencyKey: ({ input }: { readonly input: string }) => `${name}/${input}`,
      fileBoundary: { readSet: [], writeSet: [], boundaryMode: "hard" }
    }),
    { ttlMs: 86_400_000, scope: "shared" }
  )
export const Gather = sealed("Gather")
export const Draft = sealed("Draft")
export const Review = sealed("Review")
export const Summary = sealed("Summary")
export const Announce = Action.make("release/Announce", { ...Text, tier: "irreversible" })
export const Publish = Action.make("release/Publish", { ...Text, tier: "irreversible" })

const ahead = (input: string) =>
  Gather.call({ input }).pipe(
    Node.bindPlanned((input) => Draft.call({ input })),
    Node.bindPlanned((input) => Review.call({ input })),
    Node.bindPlanned((input) => Announce.call({ input }))
  )

const ship = (input: Parameters<typeof Publish.call>[0]["input"]) =>
  Publish.call({ input }).pipe(Node.bindPlanned((input) => Summary.call({ input })))

/** Runs start to end without waiting. */
export const Release = Flow.make("release/Release", {
  payload: { input: Schema.String },
  success: Schema.String,
  body: ({ input }: { readonly input: string }) => ahead(input).pipe(Node.bindPlanned(ship))
})

/** Parks on a person's approval between the announcement and the publication. */
export const Gated = Flow.make("release/Gated", {
  payload: { input: Schema.String },
  success: Schema.String,
  error: WaitFor.WaitForRequestInvalid,
  body: ({ input }: { readonly input: string }) =>
    ahead(input).pipe(
      Node.bindPlanned((announced) => Node.andThen(WaitFor.action.call({ name: "approve" }), ship(announced)))
    )
})

/** Starts a gated release as a child run of its own and waits for it. */
export const Parent = Flow.make("release/Parent", {
  payload: { input: Schema.String },
  success: Schema.String,
  error: WaitFor.WaitForRequestInvalid,
  body: (payload: { readonly input: string }) => Gated.child(payload)
})

export const bundleBytes = 2 * 1024 * 1024
/** Leaves a file too large to be recorded inline, which the next step reads. */
export const Bundle = Action.make("release/Bundle", {
  ...Text,
  tier: "sealed",
  fileBoundary: { readSet: [], writeSet: ["bundle.bin"], boundaryMode: "expected" }
})
export const Upload = Action.make("release/Upload", { ...Text, tier: "irreversible" })
/** Undone from the host's own repository when it fails. */
export const Migrate = Action.make("release/Migrate", { ...Text, tier: "compensable" })

const waits = { payload: { input: Schema.String }, success: Schema.String, error: WaitFor.WaitForRequestInvalid }
export const Packaged = Flow.make("release/Packaged", {
  ...waits,
  body: ({ input }: { readonly input: string }) =>
    Bundle.call({ input }).pipe(
      Node.bindPlanned((bundled) => Node.andThen(WaitFor.action.call({ name: "approve" }), Upload.call({ input: bundled })))
    )
})
export const Migrated = Flow.make("release/Migrated", {
  ...waits,
  body: ({ input }: { readonly input: string }) =>
    Migrate.call({ input }).pipe(Node.bindPlanned((done) => Node.andThen(WaitFor.action.call({ name: "approve" }), ship(done))))
})
/** Waits on a durable timer between the announcement and the publication. */
export const Timed = Flow.make("release/Timed", {
  payload: { input: Schema.String },
  success: Schema.String,
  error: Sleep.SleepRequestInvalid,
  body: ({ input }: { readonly input: string }) =>
    ahead(input).pipe(Node.bindPlanned((announced) => Node.andThen(Sleep.action.call({ millis: 1500 }), ship(announced))))
})

export const Leg = Action.make("release/Leg", {
  payload: { input: Schema.String, leg: Schema.String },
  success: Schema.String,
  tier: "irreversible"
})
export const legs = ["leg-1", "leg-2", "leg-3", "leg-4"] as const
/** Four irreversible steps, each behind its own approval: a run that can move many times. */
export const Relay = Flow.make("release/Relay", {
  ...waits,
  body: ({ input }: { readonly input: string }) => {
    const gated = (leg: string, input: Parameters<typeof Leg.call>[0]["input"]) =>
      Node.andThen(WaitFor.action.call({ name: leg }), Leg.call({ input, leg }))
    return gated("leg-1", input).pipe(
      Node.bindPlanned((input) => gated("leg-2", input)),
      Node.bindPlanned((input) => gated("leg-3", input)),
      Node.bindPlanned((input) => gated("leg-4", input))
    )
  }
})

/** Works through the pipeline while a second lane listens for a message. */
export const Listening = Flow.make("release/Listening", {
  ...waits,
  success: Schema.Unknown,
  body: ({ input }: { readonly input: string }) =>
    Node.all({ work: ahead(input).pipe(Node.bindPlanned(ship)), heard: WaitFor.action.call({ name: "approve" }) })
})

/** Two lanes of three steps each, side by side. */
export const Lanes = Flow.make("release/Lanes", {
  payload: { input: Schema.String },
  success: Schema.Unknown,
  body: ({ input }: { readonly input: string }) => {
    const lane = (name: string) =>
      Leg.call({ input, leg: `${name}-1` }).pipe(
        Node.bindPlanned((input) => Leg.call({ input, leg: `${name}-2` })),
        Node.bindPlanned((input) => Leg.call({ input, leg: `${name}-3` }))
      )
    return Node.all({ left: lane("left"), right: lane("right") })
  }
})

export interface World {
  /** The host's name, written beside each effect. */
  readonly host: string
  /** The effects log. */
  readonly effects: string
  readonly stepMs: number
  /** Answers with this instead of a random token, for runs compared with each other. */
  readonly token?: string | undefined
  /** Where steps read and write files. */
  readonly workspace: string
}

export interface EffectLine {
  readonly host: string
  readonly step: string
  readonly phase: "begin" | "end"
}

export const effectsOf = (file: string): ReadonlyArray<EffectLine> =>
  existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []

/** How many times each step's body started, over every host. */
export const bodies = (file: string): Record<string, number> => {
  const count: Record<string, number> = {}
  for (const line of effectsOf(file)) if (line.phase === "begin") count[line.step] = (count[line.step] ?? 0) + 1
  return count
}

export const registrations = (world: World) => {
  const log = (line: EffectLine) => Effect.sync(() => appendFileSync(world.effects, `${JSON.stringify(line)}\n`))
  const body = (step: string) => ({ input }: { readonly input: string }) =>
    Effect.gen(function*() {
      yield* log({ host: world.host, step, phase: "begin" })
      yield* Effect.sleep(step.startsWith("right") ? world.stepMs * 1.5 : world.stepMs)
      yield* log({ host: world.host, step, phase: "end" })
      if (step === "upload") return `${input}>upload:${readFileSync(`${world.workspace}/bundle.bin`).byteLength}`
      const token = step === "draft" || step === "review" ? `~${world.token ?? crypto.randomUUID().slice(0, 8)}` : ""
      return `${input}>${step}${token}`
    })
  return Layer.mergeAll(
    Gather.toLayer(body("gather"), { implementationVersion: "1" }),
    Draft.toLayer(body("draft"), { implementationVersion: "1" }),
    Review.toLayer(body("review"), { implementationVersion: "1" }),
    Announce.toLayer(body("announce")),
    Publish.toLayer(body("publish")),
    Summary.toLayer(body("summary"), { implementationVersion: "1" }),
    // Written through the service, so the engine's transaction sees it.
    Bundle.toLayer((payload) =>
      Effect.flatMap(FileSystem.FileSystem, (files) =>
        Effect.andThen(Effect.orDie(files.writeFile("bundle.bin", new Uint8Array(bundleBytes).fill(7))), body("bundle")(payload)))),
    Upload.toLayer(body("upload")),
    Migrate.toLayer(body("migrate")),
    Leg.toLayer(({ input, leg }) => body(leg)({ input })),
    WaitFor.layer,
    Sleep.layer,
    Interpreter.layer(Release),
    Interpreter.layer(Gated),
    Interpreter.layer(Parent),
    Interpreter.layer(Packaged),
    Interpreter.layer(Migrated),
    Interpreter.layer(Timed),
    Interpreter.layer(Relay),
    Interpreter.layer(Listening),
    Interpreter.layer(Lanes)
  )
}
