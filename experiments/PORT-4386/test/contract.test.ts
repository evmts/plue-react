import { Model, ModelProxy } from "@smthrs/model"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { test } from "node:test"
import { call, isOneAnswer, makeDesignHost } from "../bench/designs.ts"
import { resumeHeader } from "../src/CallHost.ts"
import {
  cutting,
  direct,
  freshDir,
  hear,
  hearAndStop,
  hosted,
  origin,
  retries,
  sleep,
  textOf,
  until,
  untimed,
  url
} from "./kit.ts"

const heardWhole = (heard: { events: Array<never> | ReadonlyArray<unknown> }, tokens: number) =>
  isOneAnswer(textOf(heard.events as never), tokens)

test("a caller that died comes back to the same call", async () => {
  for (const design of ["shared", "log"] as const) {
    const { countsOf, fetch } = await hosted({ design, kind: "anthropic" })
    const config = { design, url, modelId: "syn-n40-r200", id: "step-1" }
    // It gives up at once and tells nobody, as a killed process would.
    const died = await hear({ ...config, windowMs: -1, fetch: cutting(fetch, [900]).fetch })
    assert.equal(died.error, "transport")
    assert.ok(died.events.length > 1 && died.events.length < 40)
    const back = await hear({ ...config, fetch })
    assert.deepEqual([heardWhole(back, 40), retries(back.events), countsOf("none").calls], [true, 0, 1], design)
    const again = await hear({ ...config, fetch })
    assert.deepEqual([untimed(again.events), countsOf("none").calls], [untimed(back.events), 1])
  }
})

test("today a caller that died pays for another answer", async () => {
  const { countsOf, fetch } = await hosted({ design: "today", kind: "anthropic" })
  const config = { design: "today" as const, url, modelId: "syn-n40-r200", id: "step-1" }
  const heard = await hear({ ...config, waitMs: 1, fetch: cutting(fetch, [900]).fetch })
  assert.deepEqual([heardWhole(heard, 40), retries(heard.events), countsOf("none").calls], [true, 1, 2])
})

test("two callers of one call share one provider call, wherever they join", async () => {
  const { countsOf, fetch } = await hosted({ design: "log", kind: "openai" })
  const config = { design: "log" as const, url, modelId: "syn-n60-r200", id: "a", fetch }
  const [one, two, three] = await Promise.all([hear(config), hear(config), sleep(120).then(() => hear(config))])
  for (const heard of [one, two, three]) assert.ok(heardWhole(heard, 60))
  assert.deepEqual(untimed(two.events), untimed(one.events))
  assert.deepEqual(untimed(three.events), untimed(one.events))
  assert.equal(countsOf("none").calls, 1)
})

test("stopping the stream stops the provider", async () => {
  for (const kind of ["anthropic", "openai"] as const) {
    const { countsOf, fetch } = await hosted({ design: "log", kind })
    const config = { design: "log" as const, url, modelId: "syn-n2000-r400", id: "a", fetch }
    await hearAndStop(config, 5)
    if (kind === "openai") assert.ok(await until(() => countsOf("none").cancels === 1))
    await sleep(100)
    const { tokens } = countsOf("none")
    await sleep(150)
    assert.ok(tokens < 500, `${tokens}`)
    assert.equal(countsOf("none").tokens, tokens, kind)
    // The call has an end, so a second device sees it stop rather than wait.
    const late = await hear(config)
    assert.deepEqual([late.error, countsOf("none").calls], ["transport", 1])
  }
})

test("a call nobody comes back to is stopped, and one somebody comes back to is not", async () => {
  const { countsOf, fetch } = await hosted({ design: "log", kind: "anthropic", abandonMs: 250 })
  const config = { design: "log" as const, url, modelId: "syn-n240-r200", windowMs: -1 }
  await hear({ ...config, modelId: `${config.modelId}-tleft`, id: "left", fetch: cutting(fetch, [900]).fetch })
  await hear({ ...config, modelId: `${config.modelId}-tback`, id: "back", fetch: cutting(fetch, [900]).fetch })
  await sleep(100)
  const back = await hear({ ...config, modelId: `${config.modelId}-tback`, id: "back", fetch })
  assert.deepEqual([heardWhole(back, 240), countsOf("back").calls], [true, 1])
  assert.ok(countsOf("left").tokens < 150, `${countsOf("left").tokens}`)
})

test("a dead link is noticed in seconds, and a thinking model is not mistaken for one", async () => {
  const { countsOf, fetch } = await hosted({ design: "log", kind: "anthropic" })
  const dead = cutting(fetch, [900], "stall")
  const at = performance.now()
  const config = { design: "log" as const, url, silenceMs: 1_500 }
  const heard = await hear({ ...config, modelId: "syn-n40-r200-tdead", id: "dead", fetch: dead.fetch })
  assert.deepEqual([heardWhole(heard, 40), countsOf("dead").calls, dead.requests.length], [true, 1, 2])
  assert.ok(performance.now() - at < 4_000)
  const thinking = cutting(fetch, [])
  const slow = await hear({ ...config, modelId: "syn-n5-r200-s3500-tslow", id: "slow", fetch: thinking.fetch })
  assert.deepEqual([heardWhole(slow, 5), countsOf("slow").calls, thinking.requests.length], [true, 1, 1])
})

test("a mute provider does not look alive to a durable step, and a thinking one does", async () => {
  const beats = async (design: "today" | "log", keepAlive: boolean) => {
    let frame: string | undefined = "data: {\"type\":\"message_start\",\"message\":{\"id\":\"m\"}}\n\n"
    const upstream = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull: async (controller) => {
            if (frame === undefined) await (keepAlive ? sleep(200) : new Promise(() => {}))
            controller.enqueue(new TextEncoder().encode(frame ?? ": thinking\n\n"))
            frame = undefined
          }
        }),
        { headers: { "content-type": "text/event-stream" } }
      )
    const host = await makeDesignHost({ design, kind: "anthropic", provider: origin, dir: freshDir(), fetch: upstream })
    let heard = 0
    await Effect.runPromise(
      Stream.runDrain(call({ design, url, modelId: "m", id: "a", fetch: direct(host) })).pipe(
        Effect.provideService(Model.Liveness, Effect.sync(() => void (heard += 1))),
        Effect.timeoutOption(3_500)
      )
    )
    return heard
  }
  for (const design of ["today", "log"] as const) {
    const [thinking, mute] = await Promise.all([beats(design, true), beats(design, false)])
    assert.ok(thinking >= 3, `${design}: ${thinking}`)
    // The one frame it did send. The link's own keep-alives, one a second, are not the model's.
    assert.equal(mute, 1, design)
  }
})

test("a provider that cannot be rejoined fails as it does today", async () => {
  const heard = await Promise.all((["today", "log"] as const).map(async (design) => {
    const { countsOf, handler } = await hosted({ design, kind: "anthropic" })
    const link = cutting(direct(handler), [2_000, 2_000, 2_000, 2_000, 2_000, 2_000])
    const config = { design, kind: "anthropic", provider: origin, dir: freshDir() } as const
    const host = await makeDesignHost({ ...config, fetch: link.fetch })
    const { error } = await hear({ design, url, modelId: "syn-n40-r0", id: "a", waitMs: 1, fetch: direct(host) })
    return { error, calls: countsOf("none").calls }
  }))
  // Asking again is the durable step's decision; `today` includes that step's six attempts.
  assert.deepEqual(heard, [{ error: "transport", calls: 6 }, { error: "transport", calls: 1 }])
})

test("a caller reaches only its own calls, and one id is one request", async () => {
  const { countsOf, dir, fetch } = await hosted({ design: "log", kind: "anthropic" })
  const config = { design: "log" as const, url, modelId: "syn-n5-r0", id: "shared-id" }
  const as = (who: string): typeof globalThis.fetch => (input, init) => {
    const request = new Request(input, init)
    request.headers.set("authorization", who)
    return fetch(request)
  }
  const mine = await hear({ ...config, fetch: as("mine") })
  const theirs = await hear({ ...config, fetch: as("theirs") })
  assert.equal(countsOf("none").calls, 2)
  assert.notEqual(textOf(mine.events), textOf(theirs.events))
  const ask = (init: RequestInit, id = config.id) =>
    fetch(url, { ...init, headers: { [ModelProxy.requestIdHeader]: id, [resumeHeader]: "0", ...init.headers } })
  assert.equal((await ask({ headers: { authorization: "nobody" } })).status, 404)
  assert.equal((await ask({ headers: { authorization: "mine" } })).status, 200)
  assert.equal((await ask({ headers: { authorization: "mine", [resumeHeader]: "999999" } })).status, 409)
  assert.equal((await ask({ headers: { authorization: "mine", [resumeHeader]: "-1" } })).status, 400)
  // Same name, another question: refused, never answered with the first one's answer.
  const other = await hear({ ...config, prompt: "Something else.", fetch: as("mine") })
  assert.deepEqual([other.error, other.events.length, countsOf("none").calls], ["invalid_request", 0, 2])
  // Naming the host's own id outside the resume protocol does not play its tape.
  const taped = `log.${createHash("sha256").update("mine").update("\n").update(config.id).digest("hex")}`
  assert.ok(readdirSync(dir).includes(`${taped}.sse`))
  const design = "today" as const
  const forged = await hear({
    design,
    url,
    modelId: config.modelId,
    id: "x",
    fetch: (input, init) => {
      const request = new Request(input, init)
      request.headers.set(ModelProxy.requestIdHeader, taped)
      return fetch(request)
    }
  })
  assert.equal(countsOf("none").calls, 3)
  assert.notEqual(textOf(forged.events), textOf(mine.events))
  // No credential reaches the disk.
  for (const name of readdirSync(dir)) assert.doesNotMatch(readFileSync(`${dir}/${name}`, "utf8"), /synthetic|mine/)
})

test("old and new halves work together as they do today", async () => {
  const modelId = "syn-n400-r400"
  const old = await hosted({ design: "today", kind: "anthropic" })
  const newCaller = await hear({ design: "log", url, modelId, id: "a", fetch: old.fetch })
  assert.deepEqual([heardWhole(newCaller, 400), old.countsOf("none").calls], [true, 1])
  const fresh = await hosted({ design: "log", kind: "anthropic" })
  const oldCaller = await hear({ design: "today", url, modelId, id: "a", fetch: fresh.fetch })
  assert.deepEqual([heardWhole(oldCaller, 400), readdirSync(fresh.dir)], [true, []])
  await hearAndStop({ design: "today", url, modelId: `${modelId}-tgone`, id: "a", fetch: fresh.fetch }, 5)
  await sleep(100)
  assert.ok(fresh.countsOf("gone").tokens < 200)
})

test("a refusal is a refusal, and is not kept", async () => {
  const provider = await hosted({ design: "log", kind: "anthropic" })
  let refusing = true
  const flaky: typeof fetch = (input, init) =>
    refusing
      ? Promise.resolve(Response.json({ error: { type: "authentication_error", message: "no" } }, { status: 401 }))
      : direct(provider.handler)(input, init)
  const host = await hosted({ design: "log", kind: "anthropic", dir: freshDir(), fetch: flaky })
  const config = { design: "log" as const, url, modelId: "syn-n5-r0", fetch: host.fetch }
  assert.equal((await hear({ ...config, id: "attempt-1" })).error, "authentication")
  refusing = false
  assert.ok(heardWhole(await hear({ ...config, id: "attempt-2" }), 5))
})

test("sharing in memory survives cuts, and never splices after a restart", async () => {
  const { countsOf, fetch, handler } = await hosted({ design: "shared", kind: "anthropic" })
  for (let at = 0; at < 1_200; at += 7) {
    const link = cutting(fetch, [at])
    const heard = await hear({ design: "shared", url, modelId: `syn-n12-r0-tc${at}`, id: `${at}`, fetch: link.fetch })
    assert.deepEqual([heardWhole(heard, 12), retries(heard.events), countsOf(`c${at}`).calls], [true, 0, 1], `${at}`)
  }
  const next = await hosted({ design: "shared", kind: "anthropic", fetch: direct(handler) })
  let asks = 0
  const restarted: typeof globalThis.fetch = (input, init) =>
    (asks++ === 0 ? cutting(fetch, [900]).fetch : next.fetch)(input, init)
  const heard = await hear({ design: "shared", url, modelId: "syn-n30-r0-tre", id: "re", fetch: restarted })
  assert.deepEqual([heardWhole(heard, 30), retries(heard.events), countsOf("re").calls], [true, 1, 2])
})
