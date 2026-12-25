import { Action, Flow, HumanTask, Interpreter, RetryPolicy, Sleep } from "@smthrs/flow"
import { Journal, JournalEvent } from "@smthrs/journal"
import { Node } from "@smthrs/plan"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import * as Upgrade from "../src/Upgrade.ts"
import * as Billing from "./Billing.ts"
import * as Host from "./Host.ts"
import { file } from "./Trial.ts"

/** Runs `use` against one process of a build, and closes the process. */
const on = async <A>(
  database: string,
  build: Host.Build,
  use: (host: Host.Host) => Promise<A>,
  hostId?: string
): Promise<A> => {
  const host = Host.open(database, build, hostId)
  try {
    return await use(host)
  } finally {
    await host.close()
  }
}

const billing = (flow: Host.AnyFlow, world: Billing.World, policy?: Upgrade.Policy): Host.Build => ({
  flow,
  implementations: Billing.implementations(world),
  policy
})

const cap = (key: unknown, body: (...args: Array<any>) => any) => Node.capture({ key: JSON.stringify(key) }, body)
const flowOf = (key: unknown, body: () => any): Host.AnyFlow =>
  Flow.make("test/Flow", {
    payload: { id: Schema.String },
    success: Schema.Json,
    body: cap(key, body) as never
  }) as never
const gate = () => HumanTask.action.call({ name: "approve", kind: "confirm", prompt: "Go on?" })
const then = (first: any, ...rest: Array<any>): any => rest.reduce((all, next) => all.pipe(Node.andThen(next)), first)

/** Declares an action and its implementation, which reports every call to `world`. */
const act = (world: Array<string>, name: string, options: {
  readonly tier?: "irreversible"
  readonly success?: Schema.Top
  readonly error?: Schema.Top
  readonly version?: string
  readonly key?: string
  readonly returns?: (x: string) => Effect.Effect<any, any>
} = {}) => {
  const declared: any = Action.make(name, {
    payload: { x: Schema.String },
    success: options.success ?? Schema.String,
    ...(options.error === undefined ? {} : { error: options.error }),
    ...(options.tier === undefined ? {} : { tier: options.tier }),
    ...(options.version === undefined ? {} : { implementationVersion: options.version }),
    ...(options.key === undefined ? {} : { idempotencyKey: options.key })
  } as never)
  const layer = declared.toLayer(({ x }: { x: string }) =>
    Effect.suspend(() => {
      world.push(`${name} ${x}`)
      return options.returns?.(x) ?? Effect.succeed(`${name}:${x}`)
    }), options.version === undefined ? undefined : { implementationVersion: options.version })
  return { call: (x: any) => declared.call({ x }), layer: layer as Host.Implementations }
}
const build = (
  flow: Host.AnyFlow,
  actions: ReadonlyArray<{ readonly layer: Host.Implementations }>,
  policy?: Upgrade.Policy
): Host.Build => ({
  flow,
  implementations: Layer.mergeAll(Layer.empty as never, ...actions.map(({ layer }) => layer)) as Host.Implementations,
  policy
})

describe("shipping a change while a customer waits for an approval", () => {
  it("today: the run dies, and what it paid for is lost", async () => {
    const world: Billing.World = []
    const database = file()
    await on(database, billing(Billing.v1, world), (host) => host.start("c1", { id: "c1" }))
    const settled = await on(database, billing(Billing.v2, world), (host) => host.approve("c1"))
    expect(settled).toMatchObject({ status: "failed", code: "plan_changed" })
    expect(world).toEqual(["lookup c1", "charge c1 30"])
  })

  it("today, picked up by another host: the customer is charged twice", async () => {
    const world: Billing.World = []
    const database = file()
    await on(database, billing(Billing.v1, world), (host) => host.start("c1", { id: "c1" }), "host-1")
    const settled = await on(database, billing(Billing.v2, world), (host) => host.approve("c1"), "host-2")
    expect(settled.status).toBe("completed")
    expect(world.filter((made) => made === "charge c1 30")).toHaveLength(2)
  })

  it("today, the same build on another host charges once, so the change is what repeats it", async () => {
    const world: Billing.World = []
    const database = file()
    await on(database, billing(Billing.v1, world), (host) => host.start("c1", { id: "c1" }), "host-1")
    const settled = await on(database, billing(Billing.v1, world), (host) => host.approve("c1"), "host-2")
    expect(settled).toMatchObject({ status: "completed", value: "rcpt-c1/v1" })
    expect(world).toEqual(["lookup c1", "charge c1 30", "mail rcpt-c1 v1"])
  })

  it.each(["host", "host-2"])(
    "upgrade, on %s: the same run finishes on the new build and charges once",
    async (hostId) => {
      const world: Billing.World = []
      const database = file()
      await on(database, billing(Billing.v1, world, { release: 1 }), (host) => host.start("c1", { id: "c1" }))
      await on(database, billing(Billing.v2, world, { release: 2 }), async (host) => {
        const preview = await host.preview("c1")
        expect(preview).toMatchObject({ verdict: "upgrades", from: 1, holds: [], mayHold: [], retired: [] })
        expect(preview.steps.map(({ action, outcome }) => [action, outcome])).toEqual([
          ["tax/Rate", "runs"],
          ["crm/Lookup", "kept"],
          ["pay/Charge", "kept"],
          ["system/human-task", "resumes"],
          ["mail/Send", "runs"]
        ])
        expect(world).toEqual(["lookup c1", "charge c1 30"])
        // `approve` answers with the token the first build's link carried.
        expect(await host.approve("c1")).toMatchObject({ status: "completed", value: "rcpt-c1/v2" })
      }, hostId)
      expect(world).toEqual(["lookup c1", "charge c1 30", "tax c1", "mail rcpt-c1 v2"])
    }
  )

  it("holds a changed charge before anything runs, and says so where waiting runs are listed", async () => {
    const world: Billing.World = []
    const database = file()
    await on(database, billing(Billing.v1, world, { release: 1 }), (host) => host.start("c1", { id: "c1" }))
    await on(database, billing(Billing.dearer, world, { release: 2 }), async (host) => {
      expect(await host.preview("c1")).toMatchObject({
        verdict: "held",
        holds: [{ code: "would_repeat", action: "pay/Charge" }]
      })
      expect((await host.approve("c1")).status).toBe("suspended")
      expect(await host.waiting("c1")).toMatchObject({
        reason: "upgrade",
        request: { task: "upgrade", release: 2, holds: [{ code: "would_repeat", action: "pay/Charge" }] }
      })
      const events = await count(host, "c1", "flows.upgrade.held")
      await host.resume("c1")
      expect(await count(host, "c1", "flows.upgrade.held")).toBe(events)
    })
    expect(world).toEqual(["lookup c1", "charge c1 30"])
  })

  it.each(
    [
      ["keep", ["tax c1", "mail rcpt-c1 v3"]],
      ["run", ["tax c1", "charge c1 36", "mail rcpt-c1 v3"]]
    ] as const
  )("goes on once the author decides to %s it", async (decision, made) => {
    const world: Billing.World = []
    const database = file()
    await on(database, billing(Billing.v1, world, { release: 1 }), (host) => host.start("c1", { id: "c1" }))
    const policy = { release: 2, decide: { "pay/Charge": decision } }
    const settled = await on(database, billing(Billing.dearer, world, policy), (host) => host.approve("c1"))
    expect(settled).toMatchObject({ status: "completed", value: "rcpt-c1/v3" })
    expect(world).toEqual(["lookup c1", "charge c1 30", ...made])
  })

  it("rolls back under a higher release, and holds an old build that wakes a moved run", async () => {
    const world: Billing.World = []
    const database = file()
    await on(database, billing(Billing.v1, world, { release: 1 }), (host) => host.start("c1", { id: "c1" }))
    await on(database, billing(Billing.v2, world, { release: 2 }), (host) => host.resume("c1"))
    expect(world).toEqual(["lookup c1", "charge c1 30", "tax c1"])
    await on(database, billing(Billing.v1, world, { release: 1 }), async (host) => {
      await host.resume("c1")
      expect(await host.waiting("c1")).toMatchObject({
        reason: "upgrade",
        request: { holds: [{ code: "stale_release" }] }
      })
    })
    const settled = await on(database, billing(Billing.v1, world, { release: 3 }), (host) => host.approve("c1"))
    expect(settled).toMatchObject({ status: "completed", value: "rcpt-c1/v1" })
    expect(world).toEqual(["lookup c1", "charge c1 30", "tax c1", "mail rcpt-c1 v1"])
  })

  it("takes a run that started before it was installed, once its own build has woken it", async () => {
    const world: Billing.World = []
    const database = file()
    await on(database, billing(Billing.v1, world), (host) => host.start("c1", { id: "c1" }))
    await on(database, billing(Billing.v2, world, { release: 2 }), async (host) => {
      expect((await host.preview("c1")).holds).toMatchObject([{ code: "no_history" }])
      expect((await host.resume("c1")).status).toBe("suspended")
    })
    await on(database, billing(Billing.v1, world, { release: 1 }), (host) => host.resume("c1"))
    expect(world).toEqual(["lookup c1", "charge c1 30"])
    const settled = await on(database, billing(Billing.v2, world, { release: 2 }), (host) => host.approve("c1"))
    expect(settled).toMatchObject({ status: "completed", value: "rcpt-c1/v2" })
    expect(world).toEqual(["lookup c1", "charge c1 30", "tax c1", "mail rcpt-c1 v2"])
  })

  it("previews without writing", async () => {
    const world: Billing.World = []
    const database = file()
    await on(database, billing(Billing.v1, world, { release: 1 }), (host) => host.start("c1", { id: "c1" }))
    await on(database, billing(Billing.v1, world, { release: 1 }), async (host) => {
      const before = await count(host, "c1")
      const preview = await host.run(Upgrade.preview(Billing.dearer, { release: 2 }, "c1"))
      expect(preview.verdict).toBe("held")
      expect(await count(host, "c1")).toBe(before)
    })
  })
})

/** Entries in a run's journal. */
const count = (host: Host.Host, runId: string, eventType?: string) =>
  host.run(Effect.flatMap(Journal.Journal, (journal) =>
    Effect.map(
      journal.entries({
        runId: JournalEvent.RunId.make(runId),
        limit: 500,
        ...(eventType === undefined ? {} : { eventTypes: [eventType] })
      }),
      (page) => page.entries.length
    )))

describe("what stands and what runs again", () => {
  /** Parks `before` at its gate, then finishes it as `after`. */
  const ship = async (before: Host.Build, after: Host.Build) => {
    const database = file()
    const parked = await on(database, before, (host) => host.start("r", { id: "r" }))
    expect(parked.status).toBe("suspended")
    return on(database, after, async (host) => {
      const preview = await host.preview("r")
      const settled = await host.approve("r")
      return { preview, settled, waiting: await host.waiting("r") }
    })
  }

  it("keeps an effect whose version changed, and runs sealed work again", async () => {
    const world: Array<string> = []
    const actions = (version: string) =>
      [
        act(world, "read", { version }),
        act(world, "send", { version, tier: "irreversible" }),
        act(world, "log")
      ] as const
    const flow = ([read, send, log]: ReturnType<typeof actions>, last: string) =>
      flowOf(last, () => then(read.call("1"), send.call("1"), gate(), log.call(last)))
    const [one, two] = [actions("1"), actions("2")]
    const { settled } = await ship(
      build(flow(one, "a"), one, { release: 1 }),
      build(flow(two, "b"), two, { release: 2 })
    )
    expect(settled.status).toBe("completed")
    expect(world).toEqual(["read 1", "send 1", "read 1", "log b"])
  })

  it("holds a result the new schema cannot read, and reads a sealed one again", async () => {
    const world: Array<string> = []
    const Wider = Schema.Struct({ id: Schema.String, more: Schema.String })
    const wide = { success: Wider, returns: (x: string) => Effect.succeed({ id: x, more: x }) }
    const before = [act(world, "read"), act(world, "send", { tier: "irreversible" })] as const
    const readWide = [act(world, "read", wide), before[1]] as const
    const sendWide = [before[0], act(world, "send", { ...wide, tier: "irreversible" })] as const
    const flow = ([read, send]: ReadonlyArray<ReturnType<typeof act>>, key: string) =>
      flowOf(key, () => then(read!.call("1"), send!.call("1"), gate()))
    const again = await ship(
      build(flow(before, "a"), before, { release: 1 }),
      build(flow(readWide, "b"), readWide, { release: 2 })
    )
    expect(again.settled.status).toBe("completed")
    expect(world).toEqual(["read 1", "send 1", "read 1"])
    const held = await ship(
      build(flow(before, "a"), before, { release: 1 }),
      build(flow(sendWide, "c"), sendWide, { release: 2 })
    )
    expect(held.preview.holds).toMatchObject([{ code: "unreadable_result", action: "send" }])
    expect(held.waiting).toMatchObject({ reason: "upgrade" })
    expect(world).toHaveLength(5)
  })

  it("keeps a failure a catch recovered", async () => {
    class Declined extends Schema.TaggedError<Declined>()("Declined", { why: Schema.String }) {}
    const world: Array<string> = []
    const card = act(world, "card", {
      tier: "irreversible",
      error: Declined,
      returns: () => Effect.fail(new Declined({ why: "limit" }))
    })
    const [wire, log] = [act(world, "wire", { tier: "irreversible" }), act(world, "log")]
    const pay = () =>
      card.call("1").pipe(Node.catch({ onFailure: cap("wire", (error: any) => wire.call(error.why)) } as never))
    const before = flowOf("a", () => then(pay(), gate()))
    const after = flowOf("b", () => then(log.call("start"), pay(), gate()))
    const { settled } = await ship(
      build(before, [card, wire], { release: 1 }),
      build(after, [card, wire, log], { release: 2 })
    )
    expect(settled.status).toBe("completed")
    expect(world).toEqual(["card 1", "wire limit", "log start"])
  })

  it("pairs identical effects one for one", async () => {
    const world: Array<string> = []
    const send = act(world, "send", { tier: "irreversible" })
    const flow = (count: number) =>
      flowOf(count, () => then(send.call("1"), ...Array.from({ length: count - 1 }, () => send.call("1")), gate()))
    const { settled } = await ship(build(flow(2), [send], { release: 1 }), build(flow(3), [send], { release: 2 }))
    expect(settled.status).toBe("completed")
    expect(world).toEqual(["send 1", "send 1", "send 1"])
  })

  it("keeps a keyed step's result through two upgrades", async () => {
    const world: Array<string> = []
    const [quote, log] = [act(world, "quote", { key: "q-1", version: "1" }), act(world, "log")]
    const flow = (key: string, ...before: Array<string>) =>
      flowOf(key, () => then(log.call("0"), ...before.map((x) => log.call(x)), quote.call("1"), gate()))
    const database = file()
    await on(database, build(flow("a"), [quote, log], { release: 1 }), (host) => host.start("r", { id: "r" }))
    await on(database, build(flow("b", "1"), [quote, log], { release: 2 }), (host) => host.resume("r"))
    const settled = await on(
      database,
      build(flow("c", "1", "2"), [quote, log], { release: 3 }),
      (host) => host.approve("r")
    )
    expect(settled.status).toBe("completed")
    expect(world).toEqual(["log 0", "quote 1", "log 1", "log 2"])
  })

  it("leaves a half spent timer where it was", async () => {
    const world: Array<string> = []
    const [send, log] = [act(world, "send", { tier: "irreversible" }), act(world, "log")]
    const pause = () => Sleep.action.call({ millis: 3_600_000 } as never)
    const before = build(flowOf("a", () => then(send.call("1"), pause())), [send], { release: 1 })
    const after = build(flowOf("b", () => then(log.call("1"), send.call("1"), pause())), [send, log], { release: 2 })
    const database = file()
    // The deadline itself: the wake time a waiting run shows moves on every wake, with or without a change.
    const deadlines = () => {
      const sqlite = new DatabaseSync(database, { readOnly: true })
      const rows = sqlite.prepare("select clock_name, due_at_ms from flows_clock_deadlines").all().map((row) => ({
        ...row
      }))
      sqlite.close()
      return rows
    }
    await on(database, before, (host) => host.start("r", { id: "r" }))
    const [deadline] = deadlines()
    expect(deadline).toBeDefined()
    await on(database, after, async (host) => {
      await host.resume("r")
      expect(await host.waiting("r")).toMatchObject({ reason: "timer" })
    })
    expect(deadlines()).toEqual([deadline])
    expect(world).toEqual(["send 1", "log 1"])
  })

  it("keeps a decided race, and holds one that changed", async () => {
    const world: Array<string> = []
    const [fast, slow, log] = [
      act(world, "fast"),
      act(world, "slow", { returns: () => Effect.never }),
      act(world, "log")
    ]
    const race = () => Node.race({ fast: fast.call("1"), slow: slow.call("1") })
    const before = build(flowOf("a", () => then(race(), gate())), [fast, slow], { release: 1 })
    const same = build(flowOf("b", () => then(race(), gate(), log.call("1"))), [fast, slow, log], { release: 2 })
    // The added step takes the race's place, and the race's address with it.
    const kept = await ship(before, same)
    expect(kept.preview.verdict).toBe("held")
    const decided = await ship(before, {
      ...same,
      policy: { release: 2, decide: { [kept.preview.holds[0]!.action]: "keep" } }
    })
    expect(kept.preview.holds).toMatchObject([{ code: "join_moved" }])
    expect(decided.settled.status).toBe("completed")
  })
})

describe("the change apps/mvp shipped as a second flow, a second action and a frozen first version", () => {
  /**
   * Its shape, from apps/mvp/worker/flows/DatabaseLoadPlan.ts and decision 0150, with stand-in steps: take a
   * sample, and if it is over, alert two channels at once, each keyed by the alert and the channel, with retries.
   */
  class Unsent extends Schema.TaggedError<Unsent>()("Unsent", { channel: Schema.String }) {}
  const alerting = (world: Array<string>, version: string, used: number, down: () => boolean) => {
    const sample: any = Action.make("ops/Sample", {
      payload: { from: Schema.Int },
      success: Schema.Struct({ used: Schema.Int, over: Schema.Boolean }),
      implementationVersion: version
    })
    const deliver: any = Action.make("ops/Deliver", {
      payload: { alert: Schema.String, channel: Schema.String, used: Schema.Int },
      success: Schema.String,
      error: Unsent,
      tier: "irreversible",
      idempotencyKey: ({ alert, channel }) => ({ alert, channel }),
      retryPolicy: RetryPolicy.make({ initialMs: 1_500, factor: 1, maxMs: 1_500 })
    })
    const flow = Flow.make("ops/Load", {
      payload: { from: Schema.Int },
      success: Schema.Json,
      error: Unsent,
      body: cap("load", ({ from }) =>
        sample.call({ from }).pipe(Node.branch({
          if: cap("if", (sampled: any) => sampled.over),
          then: cap(["then", from], (sampled: any) =>
            Node.all({
              email: deliver.call({ alert: `a${from}`, channel: "email", used: sampled.used }),
              telegram: deliver.call({ alert: `a${from}`, channel: "telegram", used: sampled.used })
            })),
          else: cap("else", () => Node.succeed("quiet"))
        }))) as never
    })
    const implementations = Layer.mergeAll(
      sample.toLayer(() => Effect.sync(() => (world.push(`sample v${version}`), { used, over: true })), {
        implementationVersion: version
      }),
      deliver.toLayer(({ channel }: { channel: string }) =>
        Effect.suspend(() => {
          if (channel === "telegram" && down()) return Effect.fail(new Unsent({ channel }))
          world.push(`sent ${channel}`)
          return Effect.succeed(`${channel} ok`)
        })
      )
    )
    return { flow: flow as never, implementations: implementations as Host.Implementations }
  }

  /** The first build alerts by email while the other channel is down, and the second build arrives. */
  const ship = async (policy: (release: number) => Upgrade.Policy | undefined) => {
    const world: Array<string> = []
    const database = file()
    const one = { ...alerting(world, "1", 90, () => true), policy: policy(1) }
    await on(database, one, async (host) => {
      await host.begin("w", { from: 5 })
      await expect.poll(() => world, { timeout: 5_000 }).toEqual(["sample v1", "sent email"])
    })
    const two = { ...alerting(world, "2", 95, () => false), policy: policy(2) }
    const settled = await on(database, two, async (host) => (await host.resume("w"), host.finished("w")))
    return { world, settled }
  }

  it("today: the run dies, and the second channel is never told", async () => {
    const { settled, world } = await ship(() => undefined)
    expect(settled).toMatchObject({ status: "failed", code: "plan_changed" })
    expect(world).toEqual(["sample v1", "sent email"])
  })

  it("upgrade: the same flow takes the new sample, and each channel is told once", async () => {
    const { settled, world } = await ship((release) => ({ release }))
    expect(settled).toMatchObject({ status: "completed", value: { email: "email ok", telegram: "telegram ok" } })
    expect(world).toEqual(["sample v1", "sent email", "sample v2", "sent telegram"])
  })
})

describe("child runs", () => {
  const Child = (
    world: Array<string>,
    send: ReturnType<typeof act>
  ): Host.AnyFlow => (void world,
    Flow.make("test/Child", {
      payload: { x: Schema.String },
      success: Schema.String,
      body: cap("child", ({ x }) => send.call(x)) as never
    }) as never)

  it("keeps a finished child, and holds one whose input changed", async () => {
    const world: Array<string> = []
    const [send, log] = [act(world, "send", { tier: "irreversible" }), act(world, "log")]
    const child = Child(world, send)
    const childOf = (release: number) =>
      Upgrade.layer(child, send.layer as never, { release }) as unknown as Host.Implementations
    const make = (key: string, release: number, x: string, first: ReadonlyArray<string>) =>
      build(
        flowOf(key, () => then(log.call("0"), ...first.map((y) => log.call(y)), (child as any).child({ x }), gate())),
        [log, { layer: childOf(release) }],
        { release }
      )
    const database = file()
    await on(database, make("a", 1, "1", []), (host) => host.start("r", { id: "r" }))
    expect(world).toEqual(["log 0", "send 1"])
    await on(database, make("b", 2, "2", ["1"]), async (host) => {
      expect((await host.preview("r")).holds).toMatchObject([{ code: "would_repeat", action: "child/test/Child" }])
    })
    const settled = await on(database, make("c", 3, "1", ["1"]), (host) => host.approve("r"))
    expect(settled.status).toBe("completed")
    expect(world).toEqual(["log 0", "send 1", "log 1"])
  })

  it("moves a parent and the child it waits for, each on its own record", async () => {
    const world: Array<string> = []
    const [send, log] = [act(world, "send", { tier: "irreversible" }), act(world, "log")]
    const make = (release: number) => {
      const child: Host.AnyFlow = Flow.make("test/Child", {
        payload: { x: Schema.String },
        success: Schema.Json,
        body: cap(
          ["child", release],
          ({ x }) =>
            then(...(release > 1 ? [log.call("child")] : []) as [any], send.call(x), gate(), log.call(`${release}`))
        ) as never
      }) as never
      const parent = flowOf(
        release,
        () =>
          then(...(release > 1 ? [log.call("parent")] : []) as [any], (child as any).child({ x: "1" }), send.call("2"))
      )
      const layer = Upgrade.layer(child, Layer.mergeAll(send.layer, log.layer) as never, {
        release
      }) as unknown as Host.Implementations
      return { child, host: build(parent, [send, log, { layer }], { release }) }
    }
    const database = file()
    await on(database, make(1).host, (host) => host.start("r", { id: "r" }))
    expect(world).toEqual(["send 1"])
    const sqlite = new DatabaseSync(database, { readOnly: true })
    const id = String(sqlite.prepare("select run_id from flows_runs where run_id <> 'r'").get()!["run_id"])
    sqlite.close()
    const two = make(2)
    const settled = await on(database, two.host, async (host) => {
      await host.resume("r")
      expect(await host.waiting("r")).not.toMatchObject({ reason: "upgrade" })
      await host.approve("r", "approve", { flow: two.child, id })
      return host.resume("r")
    })
    expect(settled.status).toBe("completed")
    expect(world.filter((made) => made.startsWith("send"))).toEqual(["send 1", "send 2"])
    expect([...world].sort()).toEqual(["log 2", "log child", "log parent", "send 1", "send 2"])
  })
})

it("refuses what the interpreter refuses, with its own error", async () => {
  const world: Array<string> = []
  const log = act(world, "log")
  const database = file()
  await on(
    database,
    build(flowOf("a", () => then(log.call("1"), gate())), [log], { release: 1 }),
    (host) => host.start("r", { id: "r" })
  )
  const Other = Flow.make("test/Flow", {
    payload: { name: Schema.String },
    success: Schema.Json,
    body: cap("b", () => gate()) as never
  })
  await on(database, build(Other as never, [], { release: 2 }), async (host) => {
    const preview = await host.preview("r")
    expect(preview.verdict).toBe("refused")
    expect(preview.refusal).toBeInstanceOf(Interpreter.InterpreterError)
    expect(preview.refusal).toMatchObject({ code: "payload_changed" })
  })
})
