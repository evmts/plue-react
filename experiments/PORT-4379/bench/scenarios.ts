/**
 * What the three stacks are asked to do. A scenario gives all of them the
 * same goal, tools, waits, failures and scripts. The one difference is that a
 * script which wants things at once says `Promise.all`, and for the improved
 * original also has the `parallel` form that stack needs, since a model would
 * be told about it. The scripts are fixtures written for this comparison;
 * nothing here came from a model.
 */
import { chance, type Line, second, type ToolOptions, type World } from "./world.ts"

export type StackName = "original" | "improved" | "candidate"

export interface Scenario {
  readonly name: string
  readonly goal: string
  readonly tools: ToolOptions
  readonly prepare?: (world: World) => void
  readonly author: (context: ReadonlyArray<string>, stack: StackName) => string
  readonly modelMs?: (goal: string, draw: string) => number
  /** What a person would count as wrong, given what really happened. */
  readonly wrong: (world: World, ledger: ReadonlyArray<Line>) => ReadonlyArray<string>
  /** A second run on the same journal, after something changed. */
  readonly then?: { readonly goal?: string; readonly tools?: ToolOptions } | undefined
}

const flow = (script: string): string => `\`\`\`flow\n${script}\n\`\`\``
const recovering = (context: ReadonlyArray<string>): boolean => context.some((line) => /^\[(call_failed|stale|script_failed)\]/.test(line))
const stale = (context: ReadonlyArray<string>): boolean => context.some((line) => line.includes("[stale]"))

/** Anything sent to an outside service more than once. */
const sentTwice = (ledger: ReadonlyArray<Line>): ReadonlyArray<string> => {
  const counts = new Map<string, number>()
  for (const { outcome, tool, what } of ledger) {
    if (outcome === "ran" && (tool === "mail" || tool === "publish")) {
      counts.set(`${tool} ${what}`, (counts.get(`${tool} ${what}`) ?? 0) + 1)
    }
  }
  return [...counts].flatMap(([what, n]) => Array.from({ length: n - 1 }, () => `sent twice: ${what}`))
}

const people = ["ana", "bo", "cy", "di", "eli", "fay"]

const release = `const version = "2." + (Number((await ctx.call("read", { path: "version" })).split(".")[1]) + 1)
await ctx.call("write", { path: "version", text: version })
await ctx.call("append", { path: "changelog", text: "released " + version })
await ctx.call("publish", { tag: version })`
const mails = (to: ReadonlyArray<string>) =>
  `for (const to of ${JSON.stringify(to)}) await ctx.call("mail", { to, text: "it is out" })`

/**
 * Cut a release: read the version, bump it, write it, log it, publish it, tell
 * six people. The fifth mail fails once. `style` is how the model recovers.
 */
const releaseTrain = (style: "same" | "looks first" | "mails first"): Scenario => ({
  name: `release, one mail fails; recovery ${style === "same" ? "repeats the script" : style}`,
  goal: "release the next minor version and tell the team",
  tools: { failing: { "mail eli it is out": 1 } },
  prepare: (world) => world.write("version", "2.4"),
  author: (context) =>
    flow(
      !recovering(context) || style === "same" || stale(context)
        ? `${release}\n${mails(people)}\nreturn done("released")`
        : style === "looks first"
        ? `await ctx.call("read", { path: "changelog" }); await ctx.call("read", { path: "version" })\n${release}\n${
          mails(people)
        }\nreturn done("released")`
        : `${mails([...people].reverse())}\n${release}\nreturn done("released")`
    ),
  wrong: (world, ledger) => [
    ...sentTwice(ledger),
    ...(world.read("version") === "2.5" ? [] : [`version is ${world.read("version")}, not 2.5`]),
    ...ledger.filter(({ outcome, tool, what }) => tool === "publish" && outcome === "ran" && what !== "2.5")
      .map(({ what }) => `published ${what}`),
    ...(world.read("changelog") === "released 2.5\n"
      ? []
      : [`changelog: ${world.read("changelog").trim().replaceAll("\n", ", ")}`]),
    ...people.filter((to) => !ledger.some((l) => l.tool === "mail" && l.outcome === "ran" && l.what.startsWith(to)))
      .map((to) => `${to} was never told`)
  ]
})

const parts = ["intro", "setup", "api", "auth", "limits", "faq"]
/** From 6 to 90 s of real time per model turn, most of them near the short end. */
const uneven = (goal: string, draw: string): number => (goal.startsWith("write the") ? 32 : 6 + 84 * chance(draw + goal) ** 3) * second

/**
 * Six chapters, each drafted by its own sub-agent, checked, and rewritten by
 * another sub-agent if it is rough. Chapters do not depend on each other.
 * With `owners`, a sub-agent per chapter does all of that for its chapter,
 * which costs six more model turns and needs no `Promise.all` over steps.
 */
const chapters = (failing: ToolOptions["failing"], owners = false): Scenario => ({
  name: owners
    ? "six chapters, one owner each"
    : failing === undefined
    ? "six chapters, sub-agents at once"
    : "six chapters, one sub-agent's tool fails",
  goal: "write the handbook",
  tools: failing === undefined ? {} : { failing },
  modelMs: uneven,
  author: ([goal], stack) => {
    const [, act, part] = /^(draft|polish|own) (\w+)$/.exec(goal!) ?? []
    if (act === "draft") {
      return flow(`await ctx.call("write", { path: "${part}.md", text: "draft ${part}" }); return done("drafted")`)
    }
    if (act === "polish") {
      return flow(`const text = await ctx.call("read", { path: "${part}.md" })
await ctx.call("write", { path: "${part}.md", text: text.replace("draft", "final") }); return done("polished")`)
    }
    const agent = (act: string) => `{ goal: "${act} " + part, reads: ["/files/" + part + ".md"], writes: ["/files/" + part + ".md"] }`
    if (act === "own") {
      return flow(`const part = "${part}"
await ctx.call("agent", ${agent("draft")})
if (await ctx.call("check", { path: part + ".md" }) !== "good") await ctx.call("agent", ${agent("polish")})
return done(await ctx.call("check", { path: part + ".md" }))`)
    }
    if (owners) {
      const calls = `${JSON.stringify(parts)}.map((part) => (${agent("own")}))`
      return flow(
        stack === "improved"
          ? `return done(await ctx.call("parallel", { calls: ${calls}.map((payload) => ({ name: "agent", payload })) }))`
          : `return done(await Promise.all(${calls}.map((payload) => ctx.call("agent", payload))))`
      )
    }
    return flow(
      stack === "improved"
        ? `const parts = ${JSON.stringify(parts)}
const all = (name, list, payload) => ctx.call("parallel", { calls: list.map((part) => ({ name, payload: payload(part) })) })
await all("agent", parts, (part) => (${agent("draft")}))
const checks = await all("check", parts, (part) => ({ path: part + ".md" }))
await all("agent", parts.filter((_, i) => checks[i] !== "good"), (part) => (${agent("polish")}))
return done(await all("check", parts, (part) => ({ path: part + ".md" })))`
        : `return done(await Promise.all(${JSON.stringify(parts)}.map(async (part) => {
  await ctx.call("agent", ${agent("draft")})
  if (await ctx.call("check", { path: part + ".md" }) !== "good") await ctx.call("agent", ${agent("polish")})
  return ctx.call("check", { path: part + ".md" })
})))`
    )
  },
  wrong: (world) =>
    parts.flatMap((part) => world.read(`${part}.md`) === `final ${part}` ? [] : [`${part} is "${world.read(`${part}.md`)}"`])
})

/**
 * The recovery drops a finished step. The first script raised the version and
 * then failed; the second only reports it. The journal still holds the read
 * from before the change, and that answer is no longer true.
 */
const dropped: Scenario = {
  name: "a recovery drops a finished step",
  goal: "tell ana which version is current",
  tools: { failing: { "publish 2.5": 1 } },
  prepare: (world) => world.write("version", "2.4"),
  author: (context) =>
    flow(
      recovering(context)
        ? `const version = await ctx.call("read", { path: "version" })
await ctx.call("mail", { to: "ana", text: "now at " + version }); return done(version)`
        : `await ctx.call("read", { path: "version" }); await ctx.call("write", { path: "version", text: "2.5" })
await ctx.call("publish", { tag: "2.5" }); return done()`
    ),
  wrong: (_, ledger) => [
    ...sentTwice(ledger),
    ...ledger.filter(({ outcome, tool, what }) => tool === "mail" && outcome === "ran" && what !== "ana now at 2.5")
      .map(({ what }) => `told ${what}`)
  ]
}

/** Forty files read, two scored, a report written and mailed. Then the scoring tool is fixed, and the run is taken up again. */
const toolFix: Scenario = {
  name: "a finished run, then one tool is fixed",
  goal: "score the two key files and mail the report",
  tools: {},
  prepare: (world) => {
    for (let i = 0; i < 40; i++) world.write(`data/${i}`, "x".repeat(i))
  },
  author: () =>
    flow(`const sizes = []
for (let i = 0; i < 40; i++) sizes.push((await ctx.call("read", { path: "data/" + i })).length)
const scores = [await ctx.call("score", { path: "data/7" }), await ctx.call("score", { path: "data/9" })]
await ctx.call("mail", { to: "ana", text: "started" })
await ctx.call("write", { path: "report", text: scores.join(",") + "/" + sizes.length })
return done(await ctx.call("read", { path: "report" }))`),
  then: { tools: { score: "v2" } },
  wrong: (world, ledger) => [
    ...sentTwice(ledger),
    ...(world.read("report") === "v2:7,v2:9/40" ? [] : [`report is ${world.read("report")}`])
  ]
}

/** Twenty invitations go out. Then the goal gains one more name. */
const goalEdit: Scenario = {
  name: "a finished run, then the goal gains one name",
  goal: "invite 20 people",
  tools: {},
  author: ([goal]) =>
    flow(`for (let i = 0; i < ${/\d+/.exec(goal!)![0]}; i++) await ctx.call("mail", { to: "guest" + i, text: "join us" }); return done()`),
  then: { goal: "invite 21 people" },
  wrong: (_, ledger) => [
    ...sentTwice(ledger),
    ...(ledger.some(({ what }) => what.startsWith("guest20")) ? [] : ["guest20 was never invited"])
  ]
}

/** The adverse cases: what each stack does when a tool says nothing about its effects, or says something false. */
const footprints = (kind: "none" | "lying"): Scenario => ({
  name: kind === "none" ? "release, tools declare nothing" : "a tool lies about what it writes",
  goal: "release the next minor version and tell the team",
  tools: kind === "none" ? { failing: { "mail eli it is out": 1 }, footprints: kind } : { footprints: kind },
  prepare: (world) => world.write("version", "2.4"),
  author: () =>
    flow(
      kind === "none" ? `${release}\n${mails(people)}\nreturn done()` : `await Promise.all([
  ctx.call("write", { path: "version", text: "2.5" }), ctx.call("read", { path: "version" }).then((text) => ctx.call("publish", { tag: text }))
])
return done()`
    ),
  wrong: kind === "none" ? releaseTrain("same").wrong : (_, ledger) =>
    ledger.filter(({ outcome, tool, what }) => tool === "publish" && outcome === "ran" && what !== "2.5")
      .map(({ what }) => `published ${what} instead of 2.5`)
})

export const scenarios: ReadonlyArray<Scenario> = [
  releaseTrain("same"),
  releaseTrain("looks first"),
  releaseTrain("mails first"),
  chapters(undefined),
  chapters({ "write api.md final api": 1 }),
  chapters(undefined, true),
  dropped,
  toolFix,
  goalEdit,
  footprints("none"),
  footprints("lying")
]
