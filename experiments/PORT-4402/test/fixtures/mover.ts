/** One handoff operation in a process of its own, killed outright at a named point. */
import * as Effect from "effect/Effect"
import { readFileSync, writeFileSync } from "node:fs"
import * as Handoff from "../../src/Handoff.ts"
import { handoff, type Site } from "./host.ts"

const [site, killAt, operation, to, file, within] = process.argv.slice(2) as [string, string, string, string, string, string]
const die = (point: string) => point === killAt ? Effect.sync(() => process.kill(process.pid, "SIGKILL")) : Effect.void
const program = Effect.flatMap(Handoff.Handoff, (moves) =>
  operation === "depart"
    ? Effect.map(moves.depart({ runId: "run", to, within: Number(within) }), (left) => writeFileSync(file, left.capsule))
    : Effect.asVoid(moves.adopt(readFileSync(file, "utf8"))))
await Effect.runPromise(Effect.scoped(program.pipe(
  Effect.provide(handoff(JSON.parse(site) as Site)),
  Effect.provideService(Handoff.Checkpoint, die)
)) as Effect.Effect<void>)
