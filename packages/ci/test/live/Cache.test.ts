import { Fuzz } from "@smthrs/fuzz"
import { Arbitrary, Effect, Schema } from "effect"
import { expect, it } from "vitest"
import { cachePipe, eligible, githubRepository } from "../../src/live/Cache.ts"

const node = "/trusted/node"
const starter = () => [node, "trusted-wrapper", "trusted-cli"] as const

it("exhaustively enforces the local-only handoff for every stage, host guard and CLI source", () => {
  const guards = [
    "CI",
    "GITHUB_ACTIONS",
    "GITHUB_REF",
    "GITHUB_EVENT_NAME",
    "SMITHERS_AGENT",
    "SMTHRS_AGENT_FAKE",
    "SMITHERS_DELEGATE_ACT",
    "SMITHERS_CACHE_NAMESPACE",
    "SMITHERS_CACHE_DISCOVERY"
  ]
  let accepted = 0
  let cases = 0
  for (const stage of ["agent", "local", "draft", "pr", "merge", "release"] as const) {
    for (const disabled of [true, false]) {
      for (const program of ["smthrs", node]) {
        for (let mask = 0; mask < 2 ** guards.length; mask++) {
          const env = Object.fromEntries(guards.filter((_, i) => mask & (1 << i)).map((g) => [g, "0"]))
          if (eligible(env, stage, disabled, program)) {
            expect([stage, disabled, program, mask]).toEqual(["local", false, node, 0])
            accepted++
          }
          cases++
        }
      }
    }
  }
  expect([accepted, cases]).toEqual([1, 12288])
})

it("selects only explicit credentials and keeps them out of arguments, strings and the environment", () => {
  const url = "https://cache.example"
  const legacy = "legacy-credential"
  const read = "read-credential"
  const write = "write-credential"
  const select = (env: Record<string, string>) => cachePipe(env, "local", false, node, starter)
  const env = { SMITHERS_CACHE_URL: url, SMITHERS_CACHE_TOKEN: legacy }
  expect(select({ SMITHERS_CACHE_TOKEN: legacy })).toBeUndefined()
  expect(select({ SMITHERS_CACHE_URL: url })).toBeUndefined()
  expect(select({ ...env, SMITHERS_CACHE_READ_TOKEN: "" })).toBeUndefined()
  expect(cachePipe(env, "local", false, node, () => undefined)).toBeUndefined()
  expect(JSON.parse(select(env)!.payload())).toEqual({ url, read: legacy, write: legacy })
  const reader = select({ ...env, SMITHERS_CACHE_READ_TOKEN: read })!
  expect(JSON.parse(reader.payload())).toEqual({ url, read })
  const both = select({ ...env, SMITHERS_CACHE_READ_TOKEN: read, SMITHERS_CACHE_WRITE_TOKEN: write })!
  expect(JSON.parse(both.payload())).toEqual({ url, read, write })
  expect(JSON.stringify(both)).toBe(JSON.stringify({ command: starter() }))
  expect(JSON.parse(select({ ...env, SMITHERS_CACHE_WRITE_TOKEN: write })!.payload())).toEqual({
    url,
    read: write,
    write
  })
  expect(JSON.parse(select({ SMITHERS_CACHE_DISCOVERY: "1", SMITHERS_CACHE_TOKEN: legacy })!.payload()).url)
    .toBe("https://build.smithers.sh")
})

it("allows a canonical GitHub identity only, excluding hostile origin forms", () => {
  for (
    const origin of [
      "git@github.com:Team/Example.git",
      "https://github.com/team/example/",
      "ssh://git@github.com/team/example.git"
    ]
  ) {
    expect(githubRepository(origin)).toBe("team/example")
  }
  for (
    const origin of [
      "https://github.com@evil.invalid/team/example",
      "http://github.com/team/example",
      "https://github.com:123/team/example",
      "https://github.com/team/example?x",
      "https://github.com/team/example#x",
      "https://github.com/team/example/..",
      "https://github.com/../example"
    ]
  ) {
    expect(githubRepository(origin)).toBeUndefined()
  }
})

it("fuzzes hostile origins and partial split credentials without promoting a legacy token", async () => {
  const input = Arbitrary.schema(Schema.String)
  const report = await Effect.runPromise(Fuzz.run(input, (text) =>
    Effect.sync(() => {
      const repo = githubRepository("https://github.com/team/" + text)
      const pipe = cachePipe(
        {
          SMITHERS_CACHE_URL: "https://example.org",
          SMITHERS_CACHE_TOKEN: "legacy",
          SMITHERS_CACHE_READ_TOKEN: text
        },
        "local",
        false,
        node,
        starter
      )
      return (repo === undefined || /^team\/[a-z0-9][a-z0-9._-]{0,99}$/.test(repo)) &&
        (!pipe || !Object.hasOwn(JSON.parse(pipe.payload()), "write"))
    }), {
    seed: Number(process.env.EFFECT_FUZZ_SEED ?? "20261216"),
    executions: Number(process.env.EFFECT_FUZZ_EXECUTIONS ?? "1024")
  }))
  expect(Fuzz.formatReport(report)).toBeUndefined()
})
