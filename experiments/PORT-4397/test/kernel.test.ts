/** The claim that matters: a cleared declaration never stops in the real unattended store. */
import { Capability, CapabilitySet, Permission } from "@smthrs/capability"
import { GrantStore, HttpClient as KernelHttpClient, Workspace } from "@smthrs/kernel"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { describe, expect, test } from "vitest"
import { grants, type Policy, preflight } from "../src/index.ts"
import { random, rule } from "./oracle.ts"

const root = "/w"

/** Checks operations as a flow would: under its declaration, with nobody there to answer. */
const check = (
  rules: ReadonlyArray<Permission.Rule>,
  declared: ReadonlyArray<string>,
  operations: ReadonlyArray<Capability.Capability>
): Promise<ReadonlyArray<string>> => {
  const ceiling = declared.flatMap((text) => {
    const parsed = Capability.parsePattern(text)
    return parsed._tag === "Some" ? [parsed.value] : []
  })
  return Effect.runPromise(
    Effect.gen(function*() {
      const store = yield* GrantStore.GrantStore
      return yield* Effect.forEach(operations, (operation) =>
        store.check(operation).pipe(
          CapabilitySet.attenuate(ceiling),
          Effect.match({
            onSuccess: () => "allow",
            // A store that failed to decide keeps its own code, so it never passes for a decision.
            onFailure: ({ code }) => code === "permission_required" ? "ask" : code === "permission_denied" ? "deny" : code
          })
        ))
    }).pipe(
      Effect.provide(GrantStore.layer({ attended: false, rules }).pipe(Layer.provide(Workspace.layer(root)))),
      Effect.scoped
    )
  )
}

/** Rules and declarations in the shapes this repository's hosts and flows write. */
const rulePool = [
  "fs:read:/w/**",
  "fs:write:/w/**",
  "fs:write:/w/dist/**",
  "fs:*:/w/.git/**",
  "fs:*:/w/**/.env*",
  "fs:*:/w/.flows/**",
  "proc:spawn:pnpm *",
  "proc:spawn:pnpm test",
  "proc:spawn:git *",
  "proc:spawn:git push *",
  "proc:spawn:*",
  "net:get:registry.npmjs.org",
  "net:*:**",
  "net:private:**"
]
const declarationPool = [
  "fs:read:/w/src/**",
  "fs:write:/w/dist/**",
  "fs:write:/w/**",
  "proc:spawn:pnpm *",
  "proc:spawn:pnpm test",
  "proc:spawn:git status",
  "net:get:registry.npmjs.org",
  "net:private:**"
]
const resources: Record<string, ReadonlyArray<string>> = {
  fs: ["/w/src/a.ts", "/w/src/.env", "/w/dist/app.js", "/w/dist/.env.local", "/w/.git/config", "/w/.flows/x", "/etc/hosts"],
  proc: ["pnpm", "pnpm test", "pnpm publish --tag next", "git status", "git push origin main", "node x"],
  net: ["registry.npmjs.org", "http://10.0.0.1", "example.com"]
}
const operations = Capability.Action.literals.flatMap((action) =>
  (resources[action.split(":")[0]!] ?? []).map((resource) => Capability.make(action, resource))
)

const parse = (effect: Permission.RuleEffect, text: string): Permission.Rule => {
  const [namespace, operation, ...rest] = text.split(":")
  return rule(effect, `${namespace}:${operation}` as Capability.PatternAction, rest.join(":"))
}

describe("against the real unattended GrantStore", () => {
  test("a cleared declaration never stops, and every reported stop does", async () => {
    let cleared = 0
    let stopped = 0
    let allowed = 0
    for (let seed = 0; seed < 150; seed += 1) {
      const from = random(seed)
      const rules = Array.from({ length: 2 + from.below(6) }, () =>
        parse(from.pick(["allow", "allow", "allow", "deny", "ask"] as const), from.pick(rulePool)))
      const declared = [from.pick(declarationPool)]
      const policy: Policy = { rulesets: [rules] }
      const claim = preflight(policy, declared).claims[0]!
      const inside = operations.filter((operation) => {
        const parsed = Capability.parsePattern(declared[0]!)
        return parsed._tag === "Some" && Capability.matches(parsed.value, operation)
      })
      if (claim.status === "clear") {
        cleared += 1
        const results = await check(rules, declared, inside)
        expect(results, `seed ${seed}`).toEqual(inside.map(() => "allow"))
        allowed += results.length
      } else {
        stopped += 1
        expect(await check(rules, declared, claim.stops.map((stop) => stop.example)), `seed ${seed}`)
          .toEqual(claim.stops.map((stop) => stop.decision))
      }
    }
    // Vacuous agreement would show here.
    expect(cleared).toBeGreaterThan(15)
    expect(stopped).toBeGreaterThan(50)
    expect(allowed).toBeGreaterThan(15)
  })

  test("an operation outside the declaration is refused by the ceiling, not by the policy", async () => {
    const rules = [parse("allow", "fs:*:/w/**")]
    expect(preflight({ rulesets: [rules] }, ["fs:read:/w/src/**"]).clear).toBe(true)
    const results = await check(rules, ["fs:read:/w/src/**"], [
      Capability.make("fs:read", "/w/src/a.ts"),
      Capability.make("fs:write", "/w/src/a.ts")
    ])
    expect(results).toEqual(["allow", "deny"])
  })

  test("suggested grants finish the run in the real store, and leaving one out does not", async () => {
    const rules = [parse("allow", "fs:read:/w/**"), parse("deny", "fs:write:/w/.git/**")]
    const declared = ["fs:read:/w/**", "fs:write:/w/dist/**", "proc:spawn:pnpm *", "proc:spawn:pnpm test"]
    const repair = grants({ rulesets: [rules] }, declared)
    expect(repair.remaining.clear).toBe(true)
    // `pnpm test` needs no grant of its own once `pnpm *` is granted.
    expect(repair.grants.map((grant) => Capability.format(grant.pattern)))
      .toEqual(["fs:write:/w/dist/**", "proc:spawn:pnpm *"])
    const work = [
      Capability.make("fs:read", "/w/src/a.ts"),
      Capability.make("fs:write", "/w/dist/app.js"),
      Capability.make("proc:spawn", "pnpm test")
    ]
    const added = repair.grants.map((grant) => new Permission.Rule({ effect: "allow", pattern: grant.pattern }))
    expect(await check([...rules, ...added], declared, work)).toEqual(["allow", "allow", "allow"])
    for (const [index, grant] of repair.grants.entries()) {
      const without = [...rules, ...added.filter((_, at) => at !== index)]
      expect(await check(without, declared, [grant.needed])).toEqual(["ask"])
    }
  })
})

describe("against the real HTTP client", () => {
  /** Sends requests under a declaration, with everything granted and a transport that never leaves the process. */
  const send = (declared: string, urls: ReadonlyArray<string>) => {
    const parsed = Capability.parsePattern(declared)
    const transport = Layer.succeed(HttpClient.HttpClient)(
      HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok"))))
    )
    const store = GrantStore.layer({ attended: false, rules: [rule("allow", "*", "**")] }).pipe(
      Layer.provide(Workspace.layer(root))
    )
    return Effect.runPromise(
      Effect.forEach(urls, (url) =>
        HttpClient.get(url).pipe(
          CapabilitySet.attenuate(parsed._tag === "Some" ? [parsed.value] : []),
          Effect.match({ onSuccess: () => "sent", onFailure: () => "refused" })
        )).pipe(
          Effect.provide(KernelHttpClient.layer.pipe(Layer.provide(transport))),
          Effect.provide(store),
          Effect.scoped
        )
    )
  }

  const urls = [
    "https://registry.npmjs.org/smthrs",
    "https://API.github.com/repos",
    "https://api.example.test:8443/x",
    "http://localhost:4000/x",
    "http://127.0.0.1/x"
  ]

  // The URL forms are declarations this repository's own flows and docs use.
  test.each([
    ["net:get:registry.npmjs.org/**", "nothing", 0],
    ["net:get:https://api.github.com/**", "nothing", 0],
    ["net:get:https://registry.npmjs.org", "nothing", 0],
    ["net:get:localhost/**", "nothing", 0],
    ["net:get:API.github.com", "nothing", 0],
    ["net:get:registry.npmjs.org", "clear", 1],
    ["net:get:api.github.com", "clear", 1],
    ["net:get:api.example.test:*", "clear", 1],
    ["net:get:http://localhost:*", "clear", 1],
    ["net:get:http://*", "clear", 2],
    ["net:get:**", "clear", 5]
  ])("%s is %s, and %i of the requests are sent", async (declared, status, sent) => {
    expect(preflight({ rulesets: [[rule("allow", "*", "**")]] }, [declared]).claims[0]!.status).toBe(status)
    expect((await send(declared, urls)).filter((result) => result === "sent")).toHaveLength(sent)
  })

  test("a host that names its own operations can say so", () => {
    const open: Policy = { rulesets: [[rule("allow", "*", "**")]] }
    expect(preflight(open, ["net:get:https://api.github.com/**"], { naming: "text" }).clear).toBe(true)
  })

  test("a private origin keeps its scheme", () => {
    const open: Policy = { rulesets: [[rule("allow", "net:private", "**")]] }
    const status = (declared: string) => preflight(open, [declared]).claims[0]!.status
    expect(status("net:private:https://10.0.0.1")).toBe("clear")
    expect(status("net:private:http://localhost:4000")).toBe("clear")
    expect(status("net:private:localhost")).toBe("nothing")
  })
})
