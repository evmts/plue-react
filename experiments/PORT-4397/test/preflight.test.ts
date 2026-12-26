import { Capability, CapabilitySet, Permission } from "@smthrs/capability"
import { describe, expect, test } from "vitest"
import { confirm } from "../src/preflight.ts"
import {
  diff,
  explain,
  grants,
  ModelMismatch,
  type Policy,
  preflight,
  renderDifference,
  renderRepair,
  renderReport
} from "../src/index.ts"
import { pattern, random, rule } from "./oracle.ts"

const policy = (...rules: ReadonlyArray<Permission.Rule>): Policy => ({ rulesets: [rules] })
const status = (subject: Policy, declared: string) => preflight(subject, [declared]).claims[0]!.status
const examples = (subject: Policy, declared: string) =>
  preflight(subject, [declared]).claims[0]!.stops.map((stop) => `${stop.decision} ${Capability.format(stop.example)}`)

describe("preflight", () => {
  test("clears what one star covers, which subsumes cannot prove", () => {
    const grant = pattern("proc:spawn", "pnpm *")
    expect(Capability.subsumes(grant, pattern("proc:spawn", "pnpm run *"))).toBe(false)
    expect(status(policy(rule("allow", "proc:spawn", "pnpm *")), "proc:spawn:pnpm run *")).toBe("clear")
  })

  test("clears a set only two rules cover together", () => {
    const both = policy(rule("allow", "fs:read", "/w/**"), rule("allow", "fs:write", "/w/**"))
    expect(status(both, "fs:*:/w/**")).toBe("clear")
    expect(status(policy(rule("allow", "fs:read", "/w/**")), "fs:*:/w/**")).toBe("stops")
  })

  test("names the rule and the shortest operation for a deny inside a broad declaration", () => {
    const subject = policy(rule("allow", "fs:write", "/w/**"), rule("deny", "fs:*", "/w/.git/**"))
    const claim = preflight(subject, ["fs:write:/w/**"]).claims[0]!
    expect(claim.stops.map((stop) => [stop.decision, stop.example.resource, stop.cause])).toEqual([
      ["deny", "/w/.git/a", { kind: "rule", ruleset: 0, index: 1, rule: subject.rulesets[0]![1] }]
    ])
  })

  test("keeps the bare-command rule, and does not extend it to two stars", () => {
    expect(examples(policy(rule("allow", "proc:spawn", "npm *")), "proc:spawn:npm*"))
      .toEqual(["ask proc:spawn:npma"])
    expect(examples(policy(rule("allow", "proc:spawn", "npm **")), "proc:spawn:npm *")).toEqual(["ask proc:spawn:npm"])
  })

  test("a broad allow never clears private network access", () => {
    expect(status(policy(rule("allow", "net:*", "**")), "net:private:**")).toBe("stops")
    expect(status(policy(rule("allow", "net:private", "**")), "net:private:**")).toBe("clear")
  })

  test("a configured deny is final, and a later configured allow lifts it", () => {
    const deny = rule("deny", "fs:write", "/w/**")
    const allow = rule("allow", "fs:write", "/w/**")
    expect(status({ rulesets: [[deny], [allow]] }, "fs:write:/w/**")).toBe("stops")
    expect(status({ rulesets: [[deny, allow]] }, "fs:write:/w/**")).toBe("clear")
  })

  test("reports the ceiling as the cause outside it", () => {
    const subject: Policy = {
      rulesets: [[rule("allow", "*", "**")]],
      ceiling: CapabilitySet.fromPatterns([pattern("fs:read", "/w/**")])
    }
    expect(status(subject, "fs:read:/w/src/**")).toBe("clear")
    expect(preflight(subject, ["fs:read:/**"]).claims[0]!.stops.map((stop) => stop.cause.kind)).toEqual(["ceiling"])
  })

  test("does not call an unreadable or unreachable declaration clear", () => {
    const open = policy(rule("allow", "*", "**"))
    expect(preflight(open, ["fs:delete:/w"]).claims[0]!.status).toBe("unreadable")
    // The kernel names absolute paths, so a relative declaration permits nothing.
    expect(preflight(open, ["fs:read:src/**"]).claims[0]!.status).toBe("nothing")
    expect(preflight(open, ["fs:read:src/**"]).clear).toBe(false)
  })
})

describe("diff", () => {
  const before = policy(rule("allow", "fs:write", "/w/**"), rule("deny", "fs:write", "/w/.git/**"))

  test("shows the operation a reordering opens", () => {
    const after = policy(...[...before.rulesets[0]!].reverse())
    const [change, ...rest] = diff(before, after).changes
    expect(rest).toEqual([])
    expect([change!.from.decision, change!.to.decision, change!.example.resource]).toEqual(["deny", "allow", "/w/.git/a"])
  })

  test("proves a rewrite changes nothing", () => {
    const after = policy(rule("allow", "fs:write", "/w/*"), rule("deny", "fs:write", "/w/.git/*"))
    expect(diff(before, after)).toMatchObject({ changes: [], complete: true })
  })
})

describe("grants", () => {
  test("names a written ask the grant would answer, and never answers a deny", () => {
    const subject = policy(
      rule("allow", "fs:write", "/w/**"),
      rule("deny", "fs:write", "/w/.git/**"),
      rule("ask", "proc:spawn", "pnpm publish *")
    )
    const repair = grants(subject, ["fs:write:/w/**", "proc:spawn:pnpm *"])
    expect(repair.grants.map((grant) => Capability.format(grant.pattern))).toEqual(["proc:spawn:pnpm *"])
    expect(repair.grants[0]!.overrides.map((change) => change.example.resource)).toEqual(["pnpm publish"])
    expect(repair.remaining.claims.map((claim) => claim.status)).toEqual(["stops", "clear"])
    expect(renderRepair(repair)).toContain("overrides proc:spawn:pnpm publish: ask (configured rule 3")
  })
})

describe("where grants go", () => {
  const guard = rule("deny", "fs:write", "/w/live/**")
  const declared = ["fs:write:/w/**"]

  test("before the guard, because appending would lift it", () => {
    const subject = policy(rule("allow", "fs:read", "/w/**"), guard)
    expect(grants(subject, declared).at).toBe(1)
    const appended = policy(...subject.rulesets[0]!, rule("allow", "fs:write", "/w/**"))
    expect(diff(subject, appended).changes.map((change) => `${change.from.decision}>${change.to.decision}`))
      .toContain("deny>allow")
  })

  test("at the end when no denial is in the way", () => {
    expect(grants(policy(rule("allow", "fs:read", "/w/**")), declared).at).toBe(1)
  })

  test("never over a denial saved in a later ruleset", () => {
    const repair = grants({ rulesets: [[], [guard]] }, declared)
    expect(repair.remaining.claims[0]!.stops.map((stop) => stop.decision)).toEqual(["deny"])
  })

  test("nowhere when a denial and an ask need opposite sides", () => {
    // Before the deny, the later ask still asks. After the ask, the deny is lifted.
    const repair = grants(policy(guard, rule("ask", "fs:write", "/w/drafts/**")), declared)
    expect(repair.at).toBeUndefined()
    expect(renderRepair(repair)).toContain("no place inside it keeps every denial")
  })
})

describe("limits and refusals", () => {
  test("an exhausted search is undecided, never clear", () => {
    const subject = policy(rule("allow", "proc:spawn", `*a${"?".repeat(40)}`), rule("allow", "proc:spawn", "**b*"))
    const report = preflight(subject, [`proc:spawn:*b${"?".repeat(40)}*`], { maxWork: 5_000 })
    expect(report.claims[0]!.status).not.toBe("stops")
    const hard = policy(
      rule("deny", "proc:spawn", `*a${"?".repeat(24)}b`),
      rule("allow", "proc:spawn", `*a${"?".repeat(24)}*`)
    )
    const claim = preflight(hard, [`proc:spawn:*a${"?".repeat(24)}c`], { maxWork: 5_000 }).claims[0]!
    expect(claim.status).toBe("undecided")
    expect(preflight(hard, [`proc:spawn:*a${"?".repeat(24)}c`], { maxWork: 5_000 }).clear).toBe(false)
  })

  test("negative control: replay refuses an operation the package decides differently", () => {
    const subject = policy(rule("allow", "fs:read", "/w/**"))
    const operation = Capability.make("fs:read", "/w/a")
    expect(confirm(subject, operation, "allow").decision).toBe("allow")
    expect(() => confirm(subject, operation, "deny")).toThrow(ModelMismatch)
  })

  test("explain leaves the decision to the package on a path no rule settles", () => {
    const subject = policy(rule("allow", "fs:read", "/w/**"))
    expect(explain(subject, Capability.make("fs:read", "/w/../etc/x"))).toEqual({
      decision: "deny",
      cause: { kind: "path" }
    })
  })

  test("text from a policy or a declaration cannot forge a line", () => {
    const subject = policy(rule("deny", "proc:spawn", "a\nCLEAR      *"))
    const text = [
      renderReport(preflight(subject, ["proc:spawn:a\nCLEAR      *"])),
      renderDifference(diff(subject, policy()))
    ].join("\n")
    expect(text.split("\n").filter((line) => line.startsWith("CLEAR"))).toEqual([])
    expect(text).toContain("a\\nCLEAR")
  })

  test("long patterns up to the package's limit are searched, not skipped", () => {
    const long = `/w/${"a".repeat(Capability.maxResourceLength - 5)}`
    const subject = policy(rule("allow", "fs:read", "/w/**"), rule("deny", "fs:read", long))
    expect(preflight(subject, ["fs:read:/w/**"]).claims[0]!.stops[0]!.example.resource).toBe(long)
  })

  test("random long operations never contradict a clearance", () => {
    const words = ["pnpm", "git", "push", "test", "--force", "a", " ", " ", "-", "/"]
    let probed = 0
    for (let seed = 0; seed < 400; seed += 1) {
      const from = random(9_000 + seed)
      const text = () => Array.from({ length: 1 + from.below(4) }, () => from.pick([...words, "*", "?"])).join("")
      const subject = policy(
        rule("allow", "proc:spawn", from.pick(["**", "*", "pnpm *", "git *"])),
        ...Array.from({ length: from.below(4) }, () => rule(from.pick(["allow", "deny", "ask"]), "proc:spawn", text()))
      )
      const declared = from.pick(["pnpm *", "git *", "git push *", "*", text()])
      const cleared = status(subject, `proc:spawn:${declared}`) === "clear"
      for (let draw = 0; draw < 60; draw += 1) {
        const resource = Array.from({ length: from.below(9) }, () => from.pick(words)).join("")
        const operation = Capability.make("proc:spawn", resource)
        if (!Capability.matches(pattern("proc:spawn", declared), operation)) continue
        if (cleared) {
          probed += 1
          expect(Permission.evaluate(subject.rulesets, operation), `seed ${seed} ${resource}`).toBe("allow")
        }
      }
    }
    expect(probed).toBeGreaterThan(100)
  })
})
