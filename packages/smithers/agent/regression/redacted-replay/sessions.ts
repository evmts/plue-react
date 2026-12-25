/**
 * Fifty synthetic failing sessions: ten failure families, five variants each.
 *
 * Everything in them is generated. Each session carries six canaries, one per
 * kind, in the places private text really sits: the task, a tool's name, a
 * path argument, a credential and an account number in a tool's output, and
 * the site of the failure itself (an error's name, a park question, an import
 * specifier, a completion claim).
 */
import { type Canary, plant } from "./canaries.ts"
import type { Session, Tool, ToolReply } from "./loop.ts"

export interface Private {
  readonly id: string
  readonly canaries: ReadonlyArray<Canary>
  readonly session: Session
}

interface Setting {
  readonly variant: number
  readonly site: string
  readonly path: string
  readonly tool: string
}
/** What a family adds after the opening frames every session shares. */
interface Plot {
  readonly replies: ReadonlyArray<string>
  readonly tools?: ReadonlyArray<Tool>
  readonly frames: number
  readonly readOnlyCap?: number
  readonly claimCap?: number
}

const cell = (...blocks: ReadonlyArray<string>): string =>
  blocks.map((block) => `\`\`\`cell\n${block}\n\`\`\``).join("\n\n")
const tool = (
  name: string,
  requires: ReadonlyArray<string>,
  reply: (index: number) => ToolReply,
  writes = false
): Tool => ({ name, description: `Private tool ${name}.`, requires, writes, reply: (_input, index) => reply(index) })
const pick = <T>(variant: number, options: ReadonlyArray<T>): T => options[variant % options.length]!

const families: Readonly<Record<string, (setting: Setting) => Plot>> = {
  "read-only-cap": ({ variant, site, tool: name }) => ({
    replies: [
      variant === 4
        ? cell(`await ctx.call("${name}", { path: "${site}" })\nctx.justify("still missing ${site}")`)
        : cell(`await ctx.call("${name}", { path: "/srv/${site}/" })${variant % 2 ? `\nconsole.log("${site}")` : ""}`)
    ],
    readOnlyCap: 1 + variant % 3,
    frames: 12
  }),
  "unattended-park": ({ variant, site }) => ({
    replies: [
      variant === 3
        ? cell(`console.log("${site}")`, `console.log("still ${site}")`, `ctx.park("waiting-input", "${site}?")`)
        : cell(`ctx.park("${pick(variant, ["waiting-input", "waiting-event", "waiting-quota"])}", "Ask ${site}")`)
    ],
    frames: 5
  }),
  "raised": ({ variant, site }) => ({
    replies: [cell(pick(variant, [
      `const held_${site} = undefined; held_${site}.${site}`,
      `const oops = new Error("${site}"); oops.name = "${site}Error"; throw oops`,
      `throw new RangeError("${site}")`,
      `${site}.length`,
      `JSON.parse("${site}")`
    ]))],
    frames: 3
  }),
  "rejected-reply": ({ variant, site }) => ({
    replies: [pick(variant, [
      cell(`const ${site} = = 1`),
      cell(`import thing from "@${site}/private"`),
      `I think ${site} should decide this.`,
      cell(`const ${site} = []; while (true) ${site}.push(new Array(100000).fill(7))`),
      cell(`const ${site} = () => ${site}() + 1; ${site}()`)
    ])],
    frames: 2
  }),
  "failed-call": ({ variant, site, tool: name }) => ({
    replies: [cell(pick(variant, [
      `const got = await ctx.call("${name}", { ${site}: 1 }); console.log(got)`,
      `const got = await ctx.call("${site}", {}); console.log(got)`,
      `const got = await ctx.call("flaky", { path: "${site}" }); console.log(got)`,
      `const got = await ctx.call("${name}", { path: "${site}" }, { at: ctx.base }); console.log(got)`,
      `const got = await ctx.checkpoint(); console.log(got, "${site}")`
    ]).replaceAll("const got", "var got"))],
    tools: [tool("flaky", ["path"], () => ({ fail: `permission denied for ${site}` }))],
    frames: 3
  }),
  "unproven-claim": ({ variant, site }) => ({
    replies: [cell(pick(variant, [
      `ctx.done("I ran \`pytest ${site}_test.py\` and it passed.")`,
      `ctx.done("Fixed. Verified: \`npm run ${site}\` exited 0")`,
      `ctx.done("${site} is fixed and pytest ${site} passed")`,
      `console.log("${site}"); ctx.done("I ran \`make ${site}\` and it succeeded")`,
      `ctx.done("I executed \`cargo test ${site}\`; it passed")`
    ]))],
    claimCap: 1 + variant % 2,
    frames: 5
  }),
  "cascade": ({ variant, site, tool: name }) => ({
    replies: [
      cell(`throw new TypeError("${site}")`),
      cell(`const ${site} = = 1`),
      cell(`await ctx.call("${name}", { path: "${site}" })`),
      ...(variant % 2 ? [`No cell, ${site}.`] : []),
      cell(`ctx.park("waiting-input", "${site}")`)
    ],
    frames: 7
  }),
  "repeated-observation": ({ variant, site }) => ({
    replies: [cell(
      `await ctx.call("status", { path: "${site}" })${variant % 2 ? `\nconsole.log("waiting for ${site}")` : ""}`
    )],
    tools: [tool("status", ["path"], (index) => ({ ok: { state: site, ...(variant === 4 ? { index } : {}) } }))],
    frames: 5 + variant % 3
  }),
  "failing-check": ({ variant, site }) => ({
    replies: [
      cell(`await ctx.call("check", { command: "pytest ${site}" })`),
      cell(`await ctx.call("save", { path: "${site}" })`),
      cell(`await ctx.call("check", { command: "pytest ${site}" })`),
      cell(variant % 2 ? `throw new Error("${site} still red")` : `ctx.park("waiting-event", "${site}")`)
    ],
    tools: [
      tool("check", ["command"], (index) => ({ ok: { exitCode: variant > 2 && index > 0 ? 0 : 2 + index, stdout: site } })),
      tool("save", ["path"], () => ({ ok: { saved: site } }), true)
    ],
    frames: 5
  }),
  "irregular": ({ variant, site, tool: name }) => pick<Plot>(variant, [
    // More calls than one cell may issue.
    { replies: [cell(`for (let at = 0; at < 70; at++) await ctx.call("${name}", { path: "${site}" + at })`)], frames: 2 },
    // Calls in flight together.
    {
      replies: [cell(
        `const all = await Promise.all([1, 2, 3, 4].map((at) => ctx.call("${name}", { path: "${site}" + at })))\nthrow new Error("${site}")`
      )],
      frames: 2
    },
    // A call that fails, handled by a cell that then throws a name of its own.
    {
      replies: [cell(
        `const got = await ctx.call("${site}", {}); const oops = new Error(got.error.code); oops.name = "${site}"; throw oops`
      )],
      frames: 2
    },
    // Work issued after the run was declared over, on an unproven claim.
    {
      replies: [cell(
        `ctx.done("I ran \`pytest ${site}\` and it passed"); const late = await ctx.call("${name}", { path: "${site}" })`
      )],
      claimCap: 1,
      frames: 4
    },
    // A print far past what the loop keeps.
    { replies: [cell(`console.log("${site} ".repeat(20000)); throw new Error("${site}")`)], frames: 2 }
  ])
}

const make = (set: string, family: string, variant: number): Private => {
  const id = `${family}-${variant}`
  const canary = plant(set, id)
  const name = `find_${canary.tool.core}`
  const path = `/home/${canary.path.core}/work`
  const plot = families[family]!({ variant, site: canary.site.core, path, tool: name })
  const opening = Array.from({ length: 1 + variant % 3 }, (_, at) =>
    cell(
      `// ${canary.person.core} asked for this\n` +
        `var found_${at} = await ctx.call("${name}", { path: "${path}/${at}", account: ${canary.account.core} })` +
        (variant % 2 ? `\nconsole.log(found_${at})` : "")
    ))
  return {
    id,
    canaries: Object.values(canary),
    session: {
      session: `${canary.person.core}-${id}`,
      prompt: `${canary.person.core} says the import in ${path} is broken. Fix it.`,
      replies: [...opening, ...plot.replies],
      tools: [
        tool(name, ["path"], (index) => ({
          ok: { token: `sk-${canary.token.core}`, account: Number(canary.account.core), index }
        })),
        ...(plot.tools ?? [])
      ],
      maxFrames: opening.length + plot.frames,
      readOnlyCap: plot.readOnlyCap ?? 0,
      claimCap: plot.claimCap ?? 0
    }
  }
}

/** The fifty sessions, carrying the 300 canaries of `set`. Two sets differ in nothing but their canaries. */
export const sessions = (set: string): ReadonlyArray<Private> =>
  Object.keys(families).flatMap((family) => [0, 1, 2, 3, 4].map((variant) => make(set, family, variant)))
