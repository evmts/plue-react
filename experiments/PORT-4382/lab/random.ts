/** Random agent replies: seeded, so a failing one can be run again. */
import * as Machine from "./machine.ts"
import * as Lab from "./run.ts"
import type * as Time from "./time.ts"

/** A small seeded generator (mulberry32). */
export const dice = (seed: number) => {
  let state = seed >>> 0
  const next = () => {
    state = state + 0x6D2B79F5 >>> 0
    let mixed = Math.imul(state ^ state >>> 15, 1 | state)
    mixed = mixed + Math.imul(mixed ^ mixed >>> 7, 61 | mixed) ^ mixed
    return ((mixed ^ mixed >>> 14) >>> 0) / 4294967296
  }
  return {
    next,
    below: (limit: number) => Math.floor(next() * limit),
    pick: <A>(items: ReadonlyArray<A>): A => items[Math.floor(next() * items.length)]!
  }
}

const paths = ["src/a.py", "src/b.py", "src/c.py", "src/deep/d.py", "target/out.txt"]
/** Commands and what they really do; `sly` writes only where the measurement does not look. */
export const commands: Readonly<Record<string, Machine.Command>> = {
  test: { ms: 4000 },
  format: { ms: 1000, writes: ["src/a.py", "src/b.py"] },
  reset: { ms: 500, writes: ["*"] },
  status: {}
}

/** Writes one run of two or three cells, and the machine it runs on. */
export const scenario = (seed: number) => {
  const roll = dice(seed)
  const files = Object.fromEntries(paths.map((path, at) => [path, `body ${at}`]))
  let names = 0
  const bound: Array<string> = []
  const statement = (): string => {
    const name = `v${names++}`
    const path = JSON.stringify(roll.pick(paths))
    const held = bound.length === 0 ? undefined : roll.pick(bound)
    const kind = roll.below(20)
    const say = (code: string) => {
      bound.push(name)
      return code
    }
    if (kind < 4) {
      const at = roll.below(8) === 0 ? ", { at: ctx.base }" : ""
      return say(`const ${name} = await ctx.call("read", { path: ${path} }${at})`)
    }
    if (kind < 6) return say(`const ${name} = await ctx.call("grep", { pattern: "p${roll.below(3)}", path: "src" })`)
    if (kind === 6) {
      return say(`const ${name}s = await ctx.call("glob", { pattern: "*", path: "src" })
const ${name} = (await Promise.all(${name}s.matches.slice(0, ${1 + roll.below(4)}).map((m) => ctx.call("read", { path: m.file })))).at(-1)`)
    }
    if (kind === 7) return say(`const ${name} = await ctx.call("edit", { path: ${path} })`)
    if (kind < 10 || kind >= 16) {
      const cwd = roll.below(4) === 0 ? `, cwd: "/other"` : ""
      const at = roll.below(6) === 0 ? ", { at: ctx.base }" : ""
      return say(`const ${name} = await ctx.call("bash", { command: "${roll.pick(Object.keys(commands))}"${cwd} }${at})`)
    }
    if (kind === 10) {
      return say(`const [${name}, ${name}b] = await Promise.all([
  ctx.call("read", { path: ${path} }),
  ctx.call("${roll.pick(["read", "edit", "ls"])}", { path: ${JSON.stringify(roll.pick(paths))} })
])`)
    }
    if (kind === 11 && held !== undefined) {
      return say(`let ${name} = ${held}
if (JSON.stringify(${held}).length % ${2 + roll.below(3)} === 0) ${name} = await ctx.call("read", { path: ${path} })
else ${name} = await ctx.call("ls", { path: "src" })`)
    }
    if (kind === 12 && held !== undefined) {
      return say(`let ${name}
for (let i = 0; i < (JSON.stringify(${held}).length % 3); i++) ${name} = await ctx.call("read", { path: "src/n" + i })`)
    }
    if (kind === 13) return say(`const ${name} = await ctx.checkpoint()`)
    if (kind === 14 && held !== undefined) {
      return say(`const ${name} = await ctx.call("read", { path: String(${held}?.path ?? "src/a.py") })`)
    }
    if (held !== undefined) return `console.log(JSON.stringify(${held}))`
    return `console.log("nothing yet")`
  }
  const cells = Array.from({ length: 2 + roll.below(2) }, () => {
    const lines = Array.from({ length: 2 + roll.below(6) }, statement)
    if (roll.below(6) === 0) lines.splice(roll.below(lines.length + 1), 0, `if (${roll.below(2)}) throw new Error("stop")`)
    return lines.join("\n")
  })
  cells.push(`ctx.done(JSON.stringify([${bound.map((name) => `typeof ${name} === "undefined" ? null : ${name}`).join(", ")}]))`)
  const after = "Next I will look at what came back. ".repeat(roll.below(8))
  return {
    cells,
    replies: cells.map((cell) => Lab.reply(cell, undefined, after)),
    machine: (time: Time.Time) =>
      Machine.make({
        latency: { ...Machine.remote, parallel: roll.pick([1, 3, 16]) },
        time,
        files,
        commands,
        measured: true
      })
  }
}
