/** The same two replies, three ways: `node demo.ts`. Waits are a twentieth of full length. */
import * as Machine from "./lab/machine.ts"
import * as Lab from "./lab/run.ts"
import * as Time from "./lab/time.ts"

const cells = [
  `const found = await ctx.call("grep", { pattern: "timeout", path: "src" })
const config = await ctx.call("read", { path: "src/config.py" })
const session = await ctx.call("read", { path: found.matches[0].file })
console.log(config.content, session.content)
const suite = await ctx.call("bash", { command: "pytest -q" })
const clock = await ctx.call("read", { path: "src/clock.py" })
console.log(suite.stdout, clock.content)`,
  `await ctx.call("edit", { path: "src/session.py" })
const fixed = await ctx.call("read", { path: "src/session.py" })
ctx.done(fixed.version)`
]
const after = "I expect the default to win over the setting; the next step is to confirm where it is read. ".repeat(12)

const width = 72
const ways = [
  { name: "original", arm: "original" },
  { name: "text scan (reads the program)", arm: "runahead", runahead: { by: "text" } },
  { name: "runahead (runs the program)", arm: "runahead", runahead: { by: "realm" } }
] as const
for (const { name, ...way } of ways) {
  const time = Time.real(1 / 20)
  const machine = Machine.make({
    latency: Machine.remote,
    time,
    files: { "src/session.py": "TIMEOUT = 30", "src/config.py": "timeout = 5", "src/clock.py": "def now(): ..." },
    commands: { "pytest -q": { ms: 6000 } },
    measured: true
  })
  const replies: Array<readonly [number, number]> = []
  let began = 0
  let origin: number | undefined
  const outcome = await Lab.run({
    ...way,
    machine,
    time,
    replies: cells.map((cell) => Lab.reply(cell, "I will look at where the timeout comes from.", after)),
    pace: { thinkMs: 3000, tokensPerSecond: 60 },
    remoteTree: true,
    policy: { exclusiveTree: true, measuresTree: () => true },
    onEvent: (event) => {
      if (event._tag === "model-requested") origin ??= began = time.now()
      if (event._tag === "turn-closed") began = time.now()
      if (event._tag === "model-settled") replies.push([began, time.now()])
    }
  })
  const scale = width / 60_000
  const bar = (from: number, to: number, mark: string) => {
    const start = Math.round((from - origin!) * scale)
    return `${" ".repeat(start)}${mark.repeat(Math.max(1, Math.round((to - from) * scale)))}`
  }
  console.log(`\n${name}: ${(outcome.wallMs / 1000).toFixed(1)} s, ${outcome.calls.length} calls`)
  for (const [at, [from, to]] of replies.entries()) console.log(`  ${`reply ${at + 1}`.padEnd(22)}${bar(from, to, "=")}`)
  for (const request of machine.served) {
    const { command, path } = JSON.parse(request.json) as { command?: string; path?: string }
    const label = `${request.early ? "*" : " "}${request.flow} ${(command ?? path ?? "").replace("src/", "")}`
    console.log(`  ${label.padEnd(22)}${bar(request.startedAt, request.finishedAt ?? request.startedAt, "#")}`)
  }
}
console.log("\n= the model writing   # a request the sandbox is serving   * started before the cell asked")
