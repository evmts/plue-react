import { Effect, Stream } from "effect"
import { describe, expect, it } from "vitest"
import type * as Agent from "../src/Agent.ts"
import * as Estimate from "../src/Estimate.ts"
import * as SideQuestion from "../src/SideQuestion.ts"

const erase = (s: ReturnType<Agent.Service["run"]>) => s as unknown as Stream.Stream<unknown, unknown, never>

const makeAdapter = (answer?: string, delay?: number): SideQuestion.Adapter => ({
  provider: "test",
  modelId: "test-model",
  countTokens: (msgs) => msgs.reduce((a, m) => a + String(m["content"] ?? "").length, 0),
  ask: (_r, signal) =>
    new Promise((resolve, reject) => {
      if (delay === -1) return // never resolves
      const id = setTimeout(() => {
        if (signal.aborted) {
          reject(new Error("aborted"))
          return
        }
        resolve({ provider: "test", modelId: "test-model", answer: answer ?? "[]" })
      }, delay ?? 0)
      signal.addEventListener("abort", () => {
        clearTimeout(id)
        reject(new Error("aborted"))
      })
    })
})

const makeSeat = (provider = "test", modelId = "test-model") => ({
  id: `${provider}:${modelId}`,
  modelId,
  contextWindowTokens: 100000
})

const makeOpts = (overrides?: Partial<Agent.Options>): Agent.Options => ({
  seat: makeSeat(),
  system: ["sys"],
  prompt: "do something",
  ...overrides
} as unknown as Agent.Options)

const makeAgent = (
  events: readonly unknown[] = [{ _tag: "turn-opened" }, { _tag: "model-settled", usage: { totalTokens: 50 } }, {
    _tag: "turn-closed",
    outcome: "done"
  }]
): Agent.Service => ({
  run: (_opts: Agent.Options) => Stream.fromIterable(events) as ReturnType<Agent.Service["run"]>
})

const baseEstOpts = (store: Estimate.Store, adapter?: SideQuestion.Adapter): Estimate.EstimateOptions => ({
  identity: () => ({ runId: "r1", launchId: "l1", attempt: 0 }),
  adapter: adapter ?? makeAdapter(JSON.stringify([{ strategy: "s1", unit: "turns", expected: 5, low: 2, high: 10 }])),
  strategies: [{ name: "s1", unit: "turns" as Estimate.Unit }],
  version: "1.0",
  instruction: "estimate",
  timeoutMs: 5000,
  store,
  now: () => 1000
})

const collect = (agent: Agent.Service, opts?: Agent.Options) =>
  Effect.runPromise(Stream.runCollect(erase(agent.run(opts ?? makeOpts()))))

describe("Estimate", () => {
  it("no observable parent changes: options or event identity", async () => {
    const events = [{ _tag: "turn-opened" }, { _tag: "turn-closed", outcome: "done" }]
    const agent = makeAgent(events)
    const store = Estimate.createMemoryStore()
    const wrapped = Estimate.withEstimate(agent, baseEstOpts(store))
    const result = await collect(wrapped)
    const arr = Array.from(result as Iterable<unknown>)
    expect(arr).toHaveLength(2)
    expect(arr[0]).toBe(events[0])
    expect(arr[1]).toBe(events[1])
  })

  it("no visible messages, no calls on plain or never-subscribed", async () => {
    const store = Estimate.createMemoryStore()
    const agent = makeAgent()
    // plain agent produces no estimates
    await collect(agent)
    expect(store.claims).toHaveLength(0)
  })

  it("double wrap returns same", () => {
    const store = Estimate.createMemoryStore()
    const agent = makeAgent()
    const w1 = Estimate.withEstimate(agent, baseEstOpts(store))
    const w2 = Estimate.withEstimate(w1, baseEstOpts(store))
    expect(w2).toBe(w1)
  })

  it("duplicate claim / resume rejected", async () => {
    const store = Estimate.createMemoryStore()
    const agent = makeAgent()
    const opts = baseEstOpts(store)
    const w = Estimate.withEstimate(agent, opts)
    await collect(w)
    await collect(w) // second run same identity
    expect(store.claims).toHaveLength(1)
  })

  it("independent retry identity", async () => {
    const store = Estimate.createMemoryStore()
    let attempt = 0
    const agent = makeAgent()
    const opts: Estimate.EstimateOptions = {
      ...baseEstOpts(store),
      identity: () => ({ runId: "r1", launchId: "l1", attempt: attempt++ })
    }
    const w = Estimate.withEstimate(agent, opts)
    await collect(w)
    await collect(w)
    expect(store.claims).toHaveLength(2)
  })

  it("history extras omitted and exact snapshot & compaction", async () => {
    const store = Estimate.createMemoryStore()
    const opts = baseEstOpts(store)
    const optsWithHistory: Estimate.EstimateOptions = {
      ...opts,
      history: () => [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }]
    }
    const w = Estimate.withEstimate(makeAgent(), optsWithHistory)
    await collect(w)
    expect(store.claims).toHaveLength(1)
    const claim = store.claims[0]!
    expect(claim.context.history).toHaveLength(2)
    // snapshot is frozen
    expect(Object.isFrozen(claim)).toBe(true)
    expect(Object.isFrozen(claim.context.history[0])).toBe(true)
    expect(Object.isFrozen(claim.request.messages)).toBe(true)
  })

  it("compaction with large history fits token budget", async () => {
    const store = Estimate.createMemoryStore()
    const bigHistory = Array.from(
      { length: 1000 },
      (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: "x".repeat(100) })
    )
    const optsC: Estimate.EstimateOptions = {
      ...baseEstOpts(store),
      history: () => bigHistory
    }
    const w = Estimate.withEstimate(makeAgent(), optsC)
    await collect(w)
    expect(store.claims).toHaveLength(1)
    const claim = store.claims[0]!
    // history should be compacted to fit
    expect(claim.context.history).toHaveLength(bigHistory.length)
    const req = claim.request
    const totalTokens = optsC.adapter.countTokens([
      { role: "system", content: req.system },
      ...req.messages.map((m: { role: string; content: string }) => ({ role: m.role, content: m.content }))
    ])
    expect(totalTokens + req.maxOutputTokens).toBeLessThanOrEqual(100000)
    expect(req.representation).toBe("compacted")
  })

  it("model mismatch yields unavailable unconditionally", async () => {
    const store = Estimate.createMemoryStore()
    const adapter = makeAdapter()
    const mismatchOpts: Estimate.EstimateOptions = {
      ...baseEstOpts(store, adapter)
    }
    const badSeat = makeSeat("test", "other-model")
    const w = Estimate.withEstimate(makeAgent(), mismatchOpts)
    await collect(w, makeOpts({ seat: badSeat } as unknown as Partial<Agent.Options>))
    await store.drain!()
    expect(store.estimates.length).toBeGreaterThanOrEqual(1)
    expect(store.estimates[0]!.status).toBe("unavailable")
  })

  it("post-dispatch incorrect attested model yields unavailable", async () => {
    const store = Estimate.createMemoryStore()
    const adapter: SideQuestion.Adapter = {
      provider: "test",
      modelId: "test-model",
      countTokens: (msgs) => msgs.reduce((a, m) => a + String(m["content"] ?? "").length, 0),
      ask: () => Promise.resolve({ provider: "test", modelId: "wrong-model", answer: "[]" })
    }
    const w = Estimate.withEstimate(makeAgent(), baseEstOpts(store, adapter))
    await collect(w)
    await store.drain!()
    expect(store.estimates.some((e) => e.status === "unavailable")).toBe(true)
  })

  it("failure malformed negatives", async () => {
    const store = Estimate.createMemoryStore()
    const adapter = makeAdapter(JSON.stringify([{ strategy: "s1", unit: "turns", expected: -1, low: -2, high: 0 }]))
    const w = Estimate.withEstimate(makeAgent(), baseEstOpts(store, adapter))
    await collect(w)
    await store.drain!()
    expect(store.estimates.some((e) => e.status === "malformed")).toBe(true)
  })

  it("real timeout non-cooperative never resolving", async () => {
    const store = Estimate.createMemoryStore()
    const adapter = makeAdapter(undefined, -1) // never resolves
    const opts: Estimate.EstimateOptions = { ...baseEstOpts(store, adapter), timeoutMs: 50 }
    const w = Estimate.withEstimate(makeAgent(), opts)
    await collect(w)
    await new Promise((r) => setTimeout(r, 100))
    await store.drain!()
    expect(store.estimates.some((e) => e.status === "timeout")).toBe(true)
  })

  it("abort & stalled estimate not blocking parent", async () => {
    const store = Estimate.createMemoryStore()
    const adapter = makeAdapter(undefined, -1)
    const opts: Estimate.EstimateOptions = { ...baseEstOpts(store, adapter), timeoutMs: 200 }
    const agent = makeAgent()
    const w = Estimate.withEstimate(agent, opts)
    const result = await collect(w)
    expect(Array.from(result as Iterable<unknown>)).toHaveLength(3)
  })

  it("actuals including missing tokens", async () => {
    const store = Estimate.createMemoryStore()
    const events = [{ _tag: "turn-opened" }, { _tag: "model-settled", usage: {} }, {
      _tag: "turn-closed",
      outcome: "done"
    }]
    const w = Estimate.withEstimate(makeAgent(events), baseEstOpts(store))
    await collect(w)
    const outcome = store.outcomes[0]!
    expect(outcome.actuals.turns).toBe(1)
    expect(outcome.actuals.tokens).toBeUndefined()
  })

  it("stopped early Stream.take", async () => {
    const store = Estimate.createMemoryStore()
    const events = [{ _tag: "turn-opened" }, { _tag: "turn-opened" }, { _tag: "turn-closed", outcome: "done" }]
    const w = Estimate.withEstimate(makeAgent(events), baseEstOpts(store))
    const taken = Stream.take(erase(w.run(makeOpts())), 1)
    await Effect.runPromise(Stream.runCollect(taken))
    expect(store.outcomes.length).toBeGreaterThanOrEqual(1)
    expect(store.outcomes[0]!.status).toBe("stopped")
  })

  it("failed run", async () => {
    const store = Estimate.createMemoryStore()
    const failAgent: Agent.Service = {
      run: () => Stream.fail(new Error("boom")) as unknown as ReturnType<Agent.Service["run"]>
    }
    const w = Estimate.withEstimate(failAgent, baseEstOpts(store))
    const exit = await Effect.runPromiseExit(Stream.runCollect(erase(w.run(makeOpts()))))
    expect(exit._tag).toBe("Failure")
    expect(store.outcomes.some((o) => o.status === "failed")).toBe(true)
  })

  it("store fail open", async () => {
    const store = Estimate.createMemoryStore()
    const broken: Estimate.Store = {
      claim: () => {
        throw new Error("broken")
      },
      estimate: () => {
        throw new Error("broken")
      },
      progress: () => {
        throw new Error("broken")
      },
      outcome: () => {
        throw new Error("broken")
      }
    }
    const w = Estimate.withEstimate(makeAgent(), baseEstOpts(broken))
    const result = await collect(w)
    expect(Array.from(result as Iterable<unknown>)).toHaveLength(3)
  })

  it("native adapter test with fork", async () => {
    const store = Estimate.createMemoryStore()
    const adapter: SideQuestion.Adapter = {
      provider: "test",
      modelId: "test-model",
      countTokens: () => 10,
      ask: () => Promise.reject(new Error("should use fork")),
      fork: (_r, _s) =>
        Promise.resolve({
          provider: "test",
          modelId: "test-model",
          answer: JSON.stringify([{ strategy: "s1", unit: "turns", expected: 3, low: 1, high: 5 }])
        })
    }
    const w = Estimate.withEstimate(makeAgent(), baseEstOpts(store, adapter))
    await collect(w)
    await store.drain!()
    expect(store.estimates[0]!.status).toBe("available")
    expect(store.claims[0]!.representation).toBe("native")
  })

  it("modelStepAdapter no tools and exact pin", async () => {
    const adapter = SideQuestion.modelStepAdapter(
      "test",
      "test-model",
      () => 10,
      async (mr, _signal) => {
        expect(mr.modelId).toBe("test-model")
        expect(mr.tools).toHaveLength(0)
        expect(mr.toolChoice).toBe("none")
        return { provider: "test", modelId: "test-model", answer: "hello" }
      }
    )
    expect(adapter.provider).toBe("test")
    expect(adapter.modelId).toBe("test-model")
    const result = await adapter.ask(
      {
        provider: "test",
        modelId: "test-model",
        system: "sys",
        messages: [{ role: "user", content: "q" }],
        tools: [] as readonly [],
        maxOutputTokens: 100,
        representation: "snapshot" as const
      },
      new AbortController().signal
    )
    expect(result.answer).toBe("hello")
  })

  it("done fixture outcomes use resolved", async () => {
    const store = Estimate.createMemoryStore()
    const events = [{ _tag: "turn-opened" }, { _tag: "turn-closed", outcome: "resolved" }]
    const w = Estimate.withEstimate(makeAgent(events), baseEstOpts(store))
    await collect(w)
    expect(store.outcomes[0]!.status).toBe("completed")
  })
})

describe("estimate boundaries", () => {
  it("treats partial model usage as unknown even after a measured call", async () => {
    const events = [
      { _tag: "turn-opened" },
      { _tag: "model-settled", usage: { inputTokens: 1, outputTokens: 2 } },
      { _tag: "model-settled" },
      { _tag: "model-settled", usage: { totalTokens: 8 } },
      { _tag: "turn-closed", outcome: "suspended" },
      { _tag: "suspended" }
    ]
    const store = Estimate.createMemoryStore()
    const { now: _, ...options } = baseEstOpts(store)
    const opts = makeOpts()
    const { system: _system, ...withoutSystem } = opts
    await collect(Estimate.withEstimate(makeAgent(events), options), withoutSystem)
    await store.drain()
    expect(store.claims[0]?.context.system).toEqual([])
    expect(store.progresses.map((row) => row.actuals.tokens)).toEqual([undefined, 3, undefined, undefined])
    expect(store.outcomes[0]?.status).toBe("stopped")
    expect(store.outcomes[0]?.actuals.tokens).toBeUndefined()
  })

  it("rejects an adapter whose model attestation changes before the prediction is consumed", async () => {
    const store = Estimate.createMemoryStore()
    let firstRead = true
    const adapter: SideQuestion.Adapter = {
      ...makeAdapter(),
      ask: async () => ({
        provider: "test",
        get modelId() {
          if (!firstRead) return "other-model"
          firstRead = false
          return "test-model"
        },
        answer: JSON.stringify([{ strategy: "s1", unit: "turns", expected: 5, low: 2, high: 10 }])
      })
    }
    await collect(Estimate.withEstimate(makeAgent(), baseEstOpts(store, adapter)))
    await store.drain()
    expect(store.estimates).toMatchObject([{ status: "unavailable", values: [] }])
  })

  it("keeps an interrupted parent stopped even when a background store write fails", async () => {
    const store = Estimate.createMemoryStore()
    const agent: Agent.Service = { run: () => Stream.fromEffect(Effect.interrupt) }
    const wrapped = Estimate.withEstimate(
      agent,
      baseEstOpts({
        ...store,
        estimate: () => {
          throw new Error("unavailable")
        }
      })
    )
    const result = await Effect.runPromiseExit(Stream.runCollect(erase(wrapped.run(makeOpts()))))
    await store.drain()
    expect(result._tag).toBe("Failure")
    expect(store.outcomes[0]?.status).toBe("stopped")
  })

  it("ignores invalid claims before dispatch while still delivering parent events", async () => {
    const store = Estimate.createMemoryStore()
    const base = baseEstOpts(store)
    const invalid = [
      { timeoutMs: 0 },
      { strategies: [] },
      { strategies: [{ name: "", unit: "tokens" as const }] },
      { strategies: [{ name: "duration", unit: "minutes" as Estimate.Unit }] },
      { identity: () => ({ runId: "r", launchId: "l", attempt: -1 }) }
    ]
    for (const config of invalid) {
      const result = await collect(Estimate.withEstimate(makeAgent(), { ...base, ...config }))
      expect(Array.from(result)).toHaveLength(3)
    }
    expect(store.claims).toEqual([])
  })

  it("discards the whole prediction when any strategy is missing, duplicated or invalid", async () => {
    const first = { strategy: "s1", unit: "turns", expected: 5, low: 2, high: 10 }
    const second = { ...first, strategy: "s2", unit: "tokens" }
    for (
      const answer of [
        "invalid",
        "{}",
        "[]",
        JSON.stringify([first, second]).replace("\"low\":2", "\"low\":1e500"),
        ...[null, first, { ...second, strategy: "s3" }, { ...second, unit: "turns" }, { ...second, expected: "5" }, {
          ...second,
          low: 6
        }, { ...second, high: 4 }].map((item) => JSON.stringify([first, item]))
      ]
    ) {
      const store = Estimate.createMemoryStore()
      await collect(Estimate.withEstimate(makeAgent(), {
        ...baseEstOpts(store, makeAdapter(answer)),
        strategies: [{ name: "s1", unit: "turns" }, { name: "s2", unit: "tokens" }]
      }))
      await store.drain()
      expect(store.estimates, answer).toMatchObject([{ status: "malformed", values: [] }])
    }
  })
})
