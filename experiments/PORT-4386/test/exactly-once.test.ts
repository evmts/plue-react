import assert from "node:assert/strict"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { test } from "node:test"
import { isOneAnswer, makeDesignHost } from "../bench/designs.ts"
import { frameEnd } from "../src/Body.ts"
import {
  cutting,
  direct,
  freshDir,
  hear,
  hosted,
  origin,
  playing,
  recordings,
  retries,
  textOf,
  untimed,
  url
} from "./kit.ts"

const tokens = 6
const modelId = `syn-n${tokens}-r0`

/** The wire body of one answer from the log host, for its length. */
const bodyBytes = async (fetch: typeof globalThis.fetch, run: (fetch: typeof globalThis.fetch) => Promise<unknown>) => {
  let bytes = 0
  await run(async (input, init) => {
    const response = await fetch(input, init)
    const buffer = new Uint8Array(await response.arrayBuffer())
    bytes += buffer.length
    return new Response(buffer, response)
  })
  return bytes
}

test("without faults every recorded stream reads exactly as it does today", async () => {
  for (const { kind, name, sse } of recordings) {
    const read = async (design: "today" | "log") => {
      const provider = playing(sse)
      const host = await makeDesignHost({
        design,
        kind,
        provider: origin,
        dir: freshDir(),
        fetch: direct(provider.handler)
      })
      return hear({ design, url, modelId: "m", id: "a", fetch: direct(host) })
    }
    const today = await read("today")
    assert.equal(today.error, undefined, name)
    assert.ok(today.events.length > 1, name)
    const log = await read("log")
    assert.deepEqual([untimed(log.events), log.error], [untimed(today.events), undefined], name)
  }
})

test("a caller cut at every byte of the answer reads it once, from one provider call", async () => {
  let cuts = 0
  for (const { kind, name, sse } of recordings.filter(({ name }) => /tool-call|text/.test(name))) {
    const provider = playing(sse)
    const host = direct(
      await makeDesignHost({ design: "log", kind, provider: origin, dir: freshDir(), fetch: direct(provider.handler) })
    )
    const config = { design: "log" as const, url, modelId: "m" }
    const whole = await hear({ ...config, id: "whole", fetch: host })
    const length = await bodyBytes(host, (fetch) => hear({ ...config, id: "whole", fetch }))
    for (let at = 0; at < length; at++) {
      for (const how of ["break", "end"] as const) {
        provider.counts.calls = 0
        const link = cutting(host, [at], how)
        const heard = await hear({ ...config, id: `${at}${how}`, fetch: link.fetch })
        const where = `${name} ${how} ${at}`
        assert.deepEqual([untimed(heard.events), heard.error], [untimed(whole.events), undefined], where)
        assert.equal(provider.counts.calls, 1)
        assert.equal(link.requests.length, 2)
        cuts += 1
      }
    }
  }
  assert.ok(cuts > 4_000, `${cuts} cuts`)
})

test("a caller cut over and over still reads it once", async () => {
  const { countsOf, fetch } = await hosted({ design: "log", kind: "openai" })
  let seed = 4386
  const random = () => (seed = seed * 48_271 % 2_147_483_647) / 2_147_483_647
  for (let run = 0; run < 40; run++) {
    const link = cutting(fetch, Array.from({ length: 12 }, () => Math.floor(random() * 300)))
    const heard = await hear({ design: "log", url, modelId: `syn-n30-r0-trun${run}`, id: `${run}`, fetch: link.fetch })
    assert.deepEqual([isOneAnswer(textOf(heard.events), 30), retries(heard.events), heard.error], [true, 0, undefined])
    assert.equal(countsOf(`run${run}`).calls, 1)
  }
})

test("a provider connection cut at every byte is rejoined, not asked again", async () => {
  const probe = await hosted({ design: "log", kind: "openai" })
  const whole = await hear({ design: "log", url, modelId, id: "a", fetch: probe.fetch })
  const tape = readFileSync(`${probe.dir}/${readdirSync(probe.dir).find((name) => name.endsWith(".sse"))}`)
  const created = frameEnd(tape.subarray(0, tape.indexOf("\n\n") + 2))
  for (let at = created; at < tape.length; at++) {
    const { countsOf, handler } = await hosted({ design: "log", kind: "openai" })
    const link = cutting(direct(handler), [at])
    const host = await makeDesignHost({
      design: "log",
      kind: "openai",
      provider: origin,
      dir: freshDir(),
      background: true,
      fetch: link.fetch
    })
    const heard = await hear({ design: "log", url, modelId: `${modelId}-tx`, id: "a", fetch: direct(host) })
    assert.deepEqual([isOneAnswer(textOf(heard.events), tokens), heard.error], [true, undefined], `cut at ${at}`)
    assert.equal(heard.events.length, whole.events.length)
    assert.deepEqual([countsOf("x").calls, countsOf("x").rejoins], [1, 1])
  }
})

test("a host that died anywhere is continued by the next one", async () => {
  // Every place the tape and the log can stop, together with a torn record at the end of each.
  for (const kind of ["openai", "anthropic"] as const) {
    const first = await hosted({ design: "log", kind })
    const before = await hear({ design: "log", url, modelId, id: "a", fetch: first.fetch })
    const [log, tape] = [".log", ".sse"].map((suffix) => {
      const name = readdirSync(first.dir).find((entry) => entry.endsWith(suffix))!
      return { name, bytes: readFileSync(`${first.dir}/${name}`) }
    }) as [{ name: string; bytes: Buffer }, { name: string; bytes: Buffer }]
    const ends = (bytes: Buffer, boundary: string) => {
      const found: Array<number> = []
      for (let at = bytes.indexOf(boundary); at !== -1; at = bytes.indexOf(boundary, at + 1)) {
        found.push(at + boundary.length)
      }
      return found
    }
    const taped = ends(tape.bytes, "\n\n")
    const logged = ends(log.bytes, "\n").slice(0, -1)
    for (const tapeAt of taped) {
      for (const logAt of logged) {
        const dir = freshDir()
        writeFileSync(`${dir}/${tape.name}`, tape.bytes.subarray(0, tapeAt + (logAt % 3) * 5))
        writeFileSync(`${dir}/${log.name}`, log.bytes.subarray(0, logAt + (tapeAt % 3) * 5))
        const calls = first.countsOf("none").calls
        const host = await makeDesignHost({
          design: "log",
          kind,
          provider: origin,
          dir,
          background: true,
          fetch: direct(first.handler)
        })
        const heard = await hear({ design: "log", url, modelId, id: "a", fetch: direct(host) })
        const asked = first.countsOf("none").calls - calls
        const where = `${kind}, tape ${tapeAt}, log ${logAt}`
        assert.deepEqual([isOneAnswer(textOf(heard.events), tokens), heard.error], [true, undefined], where)
        if (kind === "openai" || tapeAt === tape.bytes.length) {
          assert.equal(asked, 0, where)
          assert.deepEqual(untimed(heard.events), untimed(before.events), where)
        } else {
          // Another answer. The log takes the first one back if it had logged a token of it. The lines before that
          // (its usage, then `text-start` with a positional id) are the same in both.
          assert.equal(asked, 1, where)
          assert.equal(retries(heard.events), log.bytes.subarray(0, logAt).includes("text-delta") ? 1 : 0, where)
        }
      }
    }
  }
})

test("the oracle rejects a lost, a repeated and a spliced token", () => {
  const answer = "1.0@5 1.1@6 1.2@7 "
  assert.equal(isOneAnswer(answer, 3), true)
  for (const wrong of ["1.0@5 1.2@7 ", "1.0@5 1.1@6 1.1@6 1.2@7 ", "1.0@5 1.1@6 2.2@9 ", ""]) {
    assert.equal(isOneAnswer(wrong, 3), false, wrong)
  }
})
