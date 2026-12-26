/**
 * One release, delegated to another machine for an approval, while everything
 * between the two machines goes wrong. The same flow under each design.
 *
 *   node demo.ts
 */
import { Effect } from "effect"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Courier } from "./src/Caller.ts"
import * as Lab from "./src/lab.ts"
import * as World from "./src/world.ts"

const story = (design: World.Design) =>
  Effect.gen(function*() {
    const from = Date.now()
    const dir = mkdtempSync(join(tmpdir(), `demo-${design}-`))
    let holder = yield* World.holder(join(dir, "holder.sqlite"))
    const net = yield* Effect.promise(() => Lab.front(holder.port, 1_500))
    const open = World.caller(join(dir, "caller.sqlite"), design, net.url)
    let caller = yield* open
    const say = (line: string) => console.log(`  ${((Date.now() - from) / 1_000).toFixed(1).padStart(5)}s  ${line}`)
    /** Says what happened and what it left the parent as; answers whether the parent is still alive. */
    const tell = (line: string) =>
      Effect.map(World.rows(caller), (rows) => {
        const { status, waiting } = rows.find((row) => row.id === "ship-1")!
        say(`${line}: parent ${status}${waiting ? ` (${waiting})` : ""}, open requests ${net.open}`)
        return status !== "failed"
      })

    console.log(`\n${design}`)
    yield* World.start(caller, World.Parent, { id: "gate:release-1" }, "ship-1")
    const child = yield* World.until("the child parked", Effect.map(World.rows(holder), (rows) =>
      rows.find((row) => row.waiting === "event")))
    yield* Effect.sleep(700)
    yield* tell("the child waits for an approval on the holder")
    if (design === "courier") {
      const [wait] = yield* World.on(caller)(Effect.flatMap(Courier, (courier) => courier.waits))
      say(`what an operator can list: ${wait!.parent} waits for ${wait!.operation} on ${wait!.target}`)
    }
    yield* Effect.sleep(1_500)
    if (yield* tell("a proxy gave up on a request silent for 1.5 s")) {
      net.down = true
      yield* holder.close
      holder = yield* World.holder(join(dir, "holder.sqlite"))
      net.target = holder.port
      net.down = false
      yield* tell("the holder was replaced")
      yield* caller.close
      say("the caller is switched off")
      yield* World.release(holder, World.Remote, child.id, "approved")
      yield* World.settledRow(holder, child.id)
      say("the approval arrives and the holder finishes the child")
      caller = yield* open
      yield* World.settledRow(caller, "ship-1", 60_000)
      yield* tell("the caller is switched on again")
    } else {
      yield* World.release(holder, World.Remote, child.id, "approved")
      yield* World.settledRow(holder, child.id)
      yield* tell("the approval arrives and the holder finishes the child, for nobody")
    }
    yield* caller.close
    yield* holder.close
    yield* Effect.promise(() => net.close())
  })

for (const design of World.designs) await Effect.runPromise(story(design).pipe(Effect.provide(Lab.quiet)))
process.exit(0)
