import { Effect } from "effect"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { accounts, program, waits } from "../bench/Trial.ts"
import { World, type WorldOptions } from "../fakes/World.ts"
import { type Host, rehearse, settling } from "../src/Change.ts"
import { type ChangeSet, digest } from "../src/ChangeSet.ts"
import type { Options } from "../src/Rehearsal.ts"
import { Reports } from "../src/Reports.ts"

/** Fresh services, a fresh report door and the change-set path over them. Everything stops at the end of `use`. */
export const stage = async <A>(options: WorldOptions, use: (on: {
  readonly world: World
  readonly reports: Reports
  readonly host: Host
  readonly rehearse: (program?: string, options?: Pick<Options, "ifItFails" | "looks">) => Promise<ChangeSet>
  readonly settling: (set: ChangeSet, approved?: ReadonlyArray<string>) => ReturnType<typeof settling>
}) => Promise<A>): Promise<A> => {
  const world = await new World(options).start()
  const reports = await new Reports().start()
  world.door = { url: reports.url, secret: reports.secret }
  const host: Host = { place: { origin: world.origin, reports: reports.url }, connections: accounts, waits }
  const running: Array<ReturnType<typeof settling>> = []
  try {
    return await use({
      world,
      reports,
      host,
      rehearse: (source = program, rest = {}) => Effect.runPromise(rehearse(host, "job", source, rest)),
      settling: (set, approved = [digest(set)]) => {
        const one = settling(host, set, mkdtempSync(join(tmpdir(), "port-4384-")), new Set(approved))
        running.push(one)
        return one
      }
    })
  } finally {
    for (const one of running) await one.stop()
    await world.stop()
    await reports.stop()
  }
}

export const cell = (body: string) => `const call = async (name, input) => {
  const reply = await ctx.call("connectors." + name, { input })
  if (reply.ok === false) throw new Error(name + ": " + reply.error.message)
  return reply
}
${body}
ctx.done({ ok: true })
`
export const ticket = (summary: string) => `await call("jira-software.createIssue", { projectKey: "WEB", issueType: "Task", summary: "${summary}" })`
