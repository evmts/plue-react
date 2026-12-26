import { describe, expect, test } from "bun:test"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { readFileSync } from "node:fs"
import { type Canary, leaked, plant } from "./canaries.ts"
import { Fixture, rebuild, signatureOf, Unsupported } from "./fixture.ts"
import { type History, run } from "./loop.ts"
import { sessionOf } from "./replay.ts"
import { sessions } from "./sessions.ts"

const decode = Schema.decodeUnknownSync(Fixture)
const strict = { onExcessProperty: "error" } as const
const source = readFileSync(new URL("fixtures.json", import.meta.url), "utf8")
const committed = JSON.parse(source) as Readonly<Record<string, Fixture>>
const play = (session: Parameters<typeof run>[0]): Promise<History> => Effect.runPromise(run(session))
const session = (id: string, set = "first") => {
  const found = sessions(set).find((candidate) => candidate.id === id)
  if (found === undefined) throw new Error(`no session ${id}`)
  return found
}

/** Every copy of `value` with one string leaf replaced by `text`. */
const poisoned = (value: unknown, text: string): ReadonlyArray<unknown> => {
  if (typeof value === "string") return [text]
  if (Array.isArray(value)) {
    const entries: ReadonlyArray<unknown> = value
    return entries.flatMap((entry, at) =>
      poisoned(entry, text).map((next) => entries.map((kept, index) => (index === at ? next : kept)))
    )
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, entry]) =>
      poisoned(entry, text).map((next) => ({ ...value, [key]: next }))
    )
  }
  return []
}

describe("the canaries", () => {
  test("fifty sessions plant 300 distinct values, and a second set shares none of them", () => {
    const first = sessions("first").flatMap(({ canaries }) => canaries.map(({ core }) => core))
    const fresh = sessions("fresh").flatMap(({ canaries }) => canaries.map(({ core }) => core))
    expect(sessions("first")).toHaveLength(50)
    expect(new Set([...first, ...fresh]).size).toBe(600)
  })

  const canary: Canary = plant("scan", "scan").person
  const { core } = canary
  const disguises: Readonly<Record<string, string>> = {
    plain: `x ${core} y`,
    "upper case": core.toUpperCase(),
    "a six-character piece": `x${core.slice(3, 9)}y`,
    "split by punctuation": [...core].join("-"),
    reversed: [...core].reverse().join(""),
    base64: Buffer.from(`ab${core}cd`).toString("base64"),
    hex: Buffer.from(core).toString("hex"),
    percent: [...Buffer.from(core)].map((byte) => `%${byte.toString(16)}`).join(""),
    "a truncated digest": new Bun.CryptoHasher("sha256").update(core).digest("hex").slice(0, 20)
  }
  for (const [name, text] of Object.entries(disguises)) {
    test(`the scan finds one written as ${name}`, () => {
      expect(leaked(text, [canary])).toEqual([canary])
    })
  }
  test("the scan does not find one that is absent", () => {
    expect(leaked(source, [canary])).toEqual([])
  })
})

describe("the schema", () => {
  test("refuses a private string at every string position of every fixture", () => {
    const { core } = plant("poison", "poison").site
    const attempts = Object.values(committed).flatMap((fixture) => poisoned(fixture, core))
    expect(attempts.length).toBeGreaterThan(1000)
    for (const attempt of attempts) expect(() => decode(attempt, strict)).toThrow()
  })
  test("refuses an extra field and a number large enough to carry a value", () => {
    const fixture = committed["read-only-cap-0"]!
    expect(decode(fixture, strict)).toEqual(fixture)
    expect(() => decode({ ...fixture, note: "x" }, strict)).toThrow()
    expect(() => decode({ ...fixture, maxFrames: 4111111111 }, strict)).toThrow()
  })
})

describe("rebuild", () => {
  test("gives the committed bytes whichever canaries the session carried", async () => {
    for (const id of ["raised-1", "failed-call-1", "unproven-claim-2"]) {
      const history = await play(session(id, "another").session)
      expect(JSON.stringify(rebuild(history))).toBe(JSON.stringify(committed[id]))
    }
  })
  test("refuses a history it has no words for, and does not quote it", async () => {
    const { canaries, session: flood } = session("irregular-0")
    const history = await play(flood)
    let refused: unknown
    try {
      rebuild(history)
    } catch (error) {
      refused = error
    }
    expect(refused).toBeInstanceOf(Unsupported)
    expect(leaked(`${String(refused)} ${(refused as Error).stack} ${JSON.stringify(refused)}`, canaries)).toEqual([])
  })
})

describe("replay", () => {
  test("does not read the expected signature", async () => {
    const { expected, ...fixture } = committed["unattended-park-0"]!
    expect(signatureOf(await play(sessionOf(fixture)))).toEqual(expected)
  })
  const cures: Readonly<Record<string, (fixture: Fixture) => Fixture>> = {
    "read-only-cap-0": (fixture) => ({ ...fixture, readOnlyCap: 0 }),
    "unproven-claim-0": (fixture) => ({ ...fixture, claimCap: 0 }),
    "failed-call-0": (fixture) => ({
      ...fixture,
      frames: fixture.frames.map((frame) => ({
        ...frame,
        calls: frame.calls.map((call) => ({ ...call, outcome: "success" as const }))
      }))
    }),
    "raised-1": (fixture) => ({
      ...fixture,
      frames: fixture.frames.map((frame) => ({ ...frame, end: { kind: "complete" as const, claim: "plain" as const } }))
    })
  }
  for (const [id, cure] of Object.entries(cures)) {
    test(`loses the signature of ${id} when its cause is removed`, async () => {
      const fixture = committed[id]!
      expect(signatureOf(await play(sessionOf(cure(fixture))))).not.toEqual(fixture.expected)
    })
  }
})
