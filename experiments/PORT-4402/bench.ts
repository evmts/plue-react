/**
 * Today's ways to continue a run elsewhere against the handoff, on one input.
 *
 *     node bench.ts compare            what each way repeats, copies and leaves running
 *     node bench.ts scale 10 1000 5000 cost of moving one run out of stores of these sizes
 *     node bench.ts pause              how long a moving run stands still
 *     node bench.ts overhead           what the fence costs runs that never move
 *     HANDOFF_POSTGRES_URL=... node bench.ts remote   one shared database at a distance
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { DurableWriter } from "@smthrs/database"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import { DisasterRecovery } from "@smthrs/engine-store"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs"
import { connect, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { carried } from "./src/Capsule.ts"
import { database, open, parked, type Site, until } from "./test/fixtures/host.ts"
import * as Release from "./test/fixtures/release.ts"

const fresh = () => mkdtempSync(join(process.env["HANDOFF_TMP"] ?? tmpdir(), "handoff-bench-"))
const median = (values: ReadonlyArray<number>) => [...values].sort((x, y) => x - y)[Math.floor(values.length / 2)]!
const summary = (values: ReadonlyArray<number>) =>
  `${median(values).toFixed(1)} (${Math.min(...values).toFixed(1)}-${Math.max(...values).toFixed(1)})`
const timed = async <A>(work: () => Promise<A>): Promise<readonly [A, number]> => {
  const from = performance.now()
  return [await work(), performance.now() - from]
}
const size = (path: string): number =>
  statSync(path).isDirectory() ? readdirSync(path).reduce((sum, name) => sum + size(join(path, name)), 0) : statSync(path).size

const databaseLayer = (filename: string) =>
  DurableWriter.layer().pipe(Layer.provideMerge(NodeDatabase.layer({ filename })), Layer.provideMerge(NodeFileSystem.layer))

/** Today's only transport: the whole store, into an empty directory. */
const backupAndRestore = async (site: Site, target: string) => {
  const directory = `${target}-backup`
  await Effect.runPromise(Effect.scoped(Effect.provide(
    DisasterRecovery.backup({ directory, snapshotDatabaseLayer: databaseLayer, objectsDirectory: `${site.directory}/${site.name}/objects` }),
    databaseLayer(database(site))
  )))
  await Effect.runPromise(Effect.scoped(Effect.provide(
    DisasterRecovery.restoreAndFence({ backupDirectory: directory, targetDirectory: target, databaseLayer }),
    NodeFileSystem.layer
  )))
  return { filename: `${target}/${DisasterRecovery.databaseFileName}`, bytes: size(directory) }
}

/** The same run, parked on its approval on the laptop, then continued on the cloud in four ways. */
const compare = async () => {
  const rows: Array<object> = []
  const attempt = async (way: string, carry: (context: { directory: string; laptop: ReturnType<typeof open>; hosts: Array<ReturnType<typeof open>> }) => Promise<{ sent: number; ids?: ReadonlyArray<string> }>, shareSteps = false) => {
    const directory = fresh()
    const laptop = open({ directory, name: "laptop", stepMs: 5, shareSteps })
    const hosts = [laptop]
    const caller = laptop.execute(Release.Gated, "run")
    await parked(laptop, "run")
    const { ids = ["run", "run"], sent } = await carry({ directory, laptop, hosts })
    // The person approves once, and each host that still believes it has the run carries on.
    const cloud = hosts.at(-1)!
    const ended = await Promise.all([[laptop, ids[0]!], [cloud, ids[1]!]].map(async ([host, id]) => {
      const { approve, execute } = host as typeof laptop
      if (JSON.stringify(await approve(Release.Gated, id as string)).includes("Failure")) return "refused"
      return JSON.stringify(await execute(Release.Gated, id as string)).includes("Success") ? "finished it" : "stopped"
    }))
    const bodies = Release.bodies(`${directory}/effects.log`)
    rows.push({
      way,
      "sealed steps repeated": ["gather", "draft", "review", "summary"].reduce((sum, step) => sum + bodies[step]! - 1, 0),
      "irreversible repeated": bodies["announce"]! + bodies["publish"]! - 2,
      laptop: ended[0],
      cloud: ended[1],
      "KB sent": Math.round(sent / 1024)
    })
    void caller
    for (const host of hosts) await host.close()
  }
  await attempt("start over", async ({ directory, hosts }) => {
    const cloud = open({ directory, name: "cloud", stepMs: 5 })
    hosts.push(cloud)
    void cloud.execute(Release.Gated, "run")
    await parked(cloud, "run")
    return { sent: 0 }
  })
  // One store holds both runs here, which is the best any shared cache can do.
  await attempt("start over, perfect step cache", async ({ hosts, laptop }) => {
    hosts.push(laptop)
    void laptop.execute(Release.Gated, "run-again")
    await parked(laptop, "run-again")
    return { sent: 0, ids: ["run", "run-again"] }
  }, true)
  await attempt("backup, restoreAndFence", async ({ directory, hosts, laptop }) => {
    const copy = await backupAndRestore(laptop.site, `${directory}/restored`)
    hosts.push(open({ directory, name: "cloud", stepMs: 5, filename: copy.filename }))
    return { sent: copy.bytes }
  })
  await attempt("handoff", async ({ directory, hosts, laptop }) => {
    const cloud = open({ directory, name: "cloud", stepMs: 5 })
    hosts.push(cloud)
    const to = await cloud.move((handoff) => handoff.address)
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to }))
    await cloud.move((handoff) => handoff.adopt(left.capsule, { digest: left.digest }))
    return { sent: left.bytes }
  })
  console.table(rows)
}

/** Fills a store by copying its one real run's rows under other ids. */
const fill = (filename: string, runs: number) => {
  const db = new DatabaseSync(filename)
  const named = new Set(["run_id", "execution_id", "child_id", "parent_id", "event_id", "lineage_id"])
  db.exec("BEGIN")
  for (const { name, run } of carried) {
    const columns = db.prepare(`PRAGMA table_xinfo(${name})`).all().filter((column) => column["hidden"] === 0).map((column) => String(column["name"]))
    if (columns.length === 0) continue
    const values = columns.map((column) => named.has(column) ? `${column} || '#' || n` : column)
    db.exec(`WITH RECURSIVE copies(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM copies WHERE n < ${runs - 1})
      INSERT INTO ${name} (${columns}) SELECT ${values} FROM ${name}, copies WHERE ${run} NOT LIKE '%#%'`)
  }
  db.exec("COMMIT")
  const count = Number(db.prepare("SELECT count(*) AS runs FROM flows_runs").get()!["runs"])
  db.close()
  return count
}

const scale = async (sizes: ReadonlyArray<number>) => {
  const rows: Array<object> = []
  for (const runs of sizes) {
    const directory = fresh()
    const site = { directory, name: "laptop", stepMs: 1 }
    const first = open(site)
    void first.execute(Release.Gated, "run")
    await parked(first, "run")
    await first.close()
    const held = fill(database(site), runs)
    const laptop = open(site)
    const cloud = open({ directory, name: "cloud", stepMs: 1 })
    const to = await cloud.move((handoff) => handoff.address)
    await laptop.move((handoff) => handoff.address)
    const [left, departMs] = await timed(() => laptop.move((handoff) => handoff.depart({ runId: "run", to })))
    const [, adoptMs] = await timed(() => cloud.move((handoff) => handoff.adopt(left.capsule)))
    // Five more moves of the same run, there and back, for the spread.
    const moves = [departMs + adoptMs]
    const home = await laptop.move((handoff) => handoff.address)
    for (let lap = 0; lap < 6; lap++) {
      const [from, at, address] = lap % 2 === 0 ? [cloud, laptop, home] as const : [laptop, cloud, to] as const
      const [, ms] = await timed(async () => {
        const again = await from.move((handoff) => handoff.depart({ runId: "run", to: address }))
        await at.move((handoff) => handoff.adopt(again.capsule))
      })
      moves.push(ms)
    }
    const copies: Array<number> = []
    let bytes = 0
    for (let lap = 0; lap < (runs > 100 ? 1 : 3); lap++) {
      const [copy, ms] = await timed(() => backupAndRestore(site, `${directory}/restored-${lap}`))
      copies.push(ms)
      bytes = copy.bytes
    }
    rows.push({ "runs in store": held, "store MB": (size(database(site)) / 1e6).toFixed(1), "handoff KB": (left.bytes / 1024).toFixed(1), "handoff ms": summary(moves), "backup+restore KB": (bytes / 1024).toFixed(0), "backup+restore ms": summary(copies) })
    await laptop.close()
    await cloud.close()
  }
  console.table(rows)
}

const pause = async () => {
  const waits: Array<number> = [], transfers: Array<number> = [], resumes: Array<number> = []
  let interrupted = 0
  for (let lap = 0; lap < 8; lap++) {
    const directory = fresh()
    const laptop = open({ directory, name: "laptop", stepMs: 100 })
    const cloud = open({ directory, name: "cloud", stepMs: 100 })
    const lines = () => Release.effectsOf(`${directory}/effects.log`)
    const to = await cloud.move((handoff) => handoff.address)
    await laptop.move((handoff) => handoff.address)
    void laptop.execute(Release.Release, "run")
    await until("a step", () => lines().length > 0)
    await new Promise((resolve) => setTimeout(resolve, lap * 37))
    const [left, waited] = await timed(() => laptop.move((handoff) => handoff.depart({ runId: "run", to })))
    interrupted += left.interrupted
    const [, transfer] = await timed(() => cloud.move((handoff) => handoff.adopt(left.capsule)))
    const [, resumed] = await timed(async () => {
      void cloud.execute(Release.Release, "run")
      await until("the cloud's first step", () => lines().some((line) => line.host === "cloud"))
    })
    await until("the end", () => lines().some((line) => line.step === "summary" && line.phase === "end"))
    if (Object.values(Release.bodies(`${directory}/effects.log`)).some((count) => count !== 1)) throw new Error("a step ran twice")
    waits.push(waited); transfers.push(transfer); resumes.push(resumed)
    await laptop.close(); await cloud.close()
  }
  console.table({ "depart, 100 ms steps": summary(waits), "adopt": summary(transfers), "first step after": summary(resumes), "steps interrupted": interrupted })
}

const overhead = async () => {
  const [plain, fenced] = await Promise.all(["plain", "fenced"].map(async (name) => {
    const site = { directory: fresh(), name, stepMs: 0 }
    // Installed by a host that is gone again, so both engines run with the same connections open.
    const first = open(site)
    if (name === "fenced") await first.move((handoff) => handoff.address)
    else await first.execute(Release.Release, "first")
    await first.close()
    return open(site)
  }))
  const samples = { plain: [] as Array<number>, fenced: [] as Array<number> }
  for (let batch = 0; batch < 25; batch++) {
    for (const [name, host] of batch % 2 === 0 ? [["plain", plain!], ["fenced", fenced!]] as const : [["fenced", fenced!], ["plain", plain!]] as const) {
      const [, ms] = await timed(async () => {
        for (let run = 0; run < 5; run++) await host.execute(Release.Release, `${name}-${batch}-${run}`)
      })
      if (batch >= 1) samples[name].push(ms / 5)
    }
  }
  await plain!.close(); await fenced!.close()
  // The same guarded writes alone, where the triggers are not lost in everything else a run does.
  const writes = { plain: [] as Array<number>, fenced: [] as Array<number> }
  const rows = 5000
  for (let batch = 0; batch < 9; batch++) {
    for (const [name, host] of [["plain", plain!], ["fenced", fenced!]] as const) {
      const db = new DatabaseSync(database(host.site))
      const attempt = db.prepare(`INSERT INTO flows_attempts SELECT run_id, step_key_digest, ? + attempt, state, started_at_ms, finished_at_ms,
        heartbeat_at_ms, checkpoint_json, error_json, outcome_json, meta_json FROM flows_attempts WHERE run_id = ? AND attempt = 1 LIMIT 1`)
      db.exec("BEGIN")
      const from = performance.now()
      for (let row = 0; row < rows; row++) attempt.run(1 + batch * rows + row, `${name}-0-0`)
      if (batch >= 2) writes[name].push((performance.now() - from) * 1000 / rows)
      db.exec("COMMIT")
      db.close()
    }
  }
  console.table({
    "ms per six-step run, no fence": summary(samples.plain),
    "ms per six-step run, fence": summary(samples.fenced),
    "us per attempt inserted, no fence": summary(writes.plain),
    "us per attempt inserted, fence": summary(writes.fenced)
  })
}

/** Every host on one database across a network, which is the other way to continue anywhere. */
const remote = async () => {
  const target = new URL(process.env["HANDOFF_POSTGRES_URL"]!)
  const rows: Array<object> = []
  for (const roundTripMs of [0, 20]) {
    let requests = 0
    const later = (forward: () => void) => roundTripMs === 0 ? forward() : void setTimeout(forward, roundTripMs / 2)
    const proxy = createServer((near) => {
      const far = connect(Number(target.port), target.hostname)
      near.setNoDelay(true); far.setNoDelay(true)
      let answered = true
      near.on("data", (data) => { if (answered) requests++; answered = false; later(() => far.write(data)) })
      far.on("data", (data) => { answered = true; later(() => near.write(data)) })
      near.on("close", () => far.destroy()); far.on("close", () => near.destroy())
      near.on("error", () => {}); far.on("error", () => {})
    })
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve))
    const url = new URL(target); url.port = String((proxy.address() as { port: number }).port)
    const host = open({ directory: fresh(), name: "laptop", stepMs: 5, filename: String(url) })
    await host.query("SELECT 1")
    const before = requests
    const [, ms] = await timed(() => host.execute(Release.Release, `timed-${roundTripMs}-${Date.now()}`))
    rows.push({ database: `shared, ${roundTripMs} ms away`, "ms per run": Math.round(ms), "round trips": requests - before })
    await host.close(); proxy.close()
  }
  const local = open({ directory: fresh(), name: "laptop", stepMs: 5 })
  await local.execute(Release.Release, "warm")
  const [, ms] = await timed(() => local.execute(Release.Release, "timed"))
  rows.push({ database: "local, handed off when needed", "ms per run": Math.round(ms), "round trips": 0 })
  await local.close()
  console.table(rows)
}

const [command, ...sizes] = process.argv.slice(2)
console.log("load average", readFileSync("/proc/loadavg", "utf8").trim())
await ({ compare, scale: () => scale(sizes.map(Number)), pause, overhead, remote } as Record<string, () => Promise<void>>)[command ?? "compare"]!()
process.exit(0)
