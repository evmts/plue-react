import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test, { after } from "node:test"
import { fileURLToPath } from "node:url"
import { engineRuns, toJsonl } from "./evidence-engine.mjs"
import { readEvidence } from "./site/cache-evidence.mjs"

const home = mkdtempSync(join(tmpdir(), "cache-inspect-"))

// The engine deletes its database when it returns. Its inputs are pulled one at
// a time, so the last pull copies the finished runs out of the open database.
async function recordRuns() {
  const temp = process.env.TMPDIR, scratch = mkdtempSync(join(home, "engine-")), path = join(home, "state.sqlite")
  process.env.TMPDIR = scratch
  try {
    const runs = await engineRuns((function*() {
      yield ["cold", "a"]
      yield ["warm", "a"]
      yield ["edited", "b"]
      const live = new DatabaseSync(join(scratch, readdirSync(scratch)[0], "state.sqlite"))
      live.prepare("VACUUM INTO ?").run(path)
      live.close()
    })())
    return { path, runs }
  } finally {
    if (temp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = temp
  }
}
// Runs before any test is registered, so cleanup cannot overtake it.
const { path: state, runs: [cold, warm, edited] } = await recordRuns()

after(() => rmSync(home, { recursive: true, force: true }))

const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("./cache-inspect.mjs", import.meta.url)), ...args], { encoding: "utf8" })
const inspected = (...args) => {
  const { status, stdout, stderr } = cli(...args)
  assert.equal(status, 0, stderr)
  return { raw: stdout, runs: readEvidence(stdout).runs, run: readEvidence(stdout).runs[0] }
}
const refused = (pattern, ...args) => {
  const { status, stdout, stderr } = cli(...args)
  assert.deepEqual([status, stdout], [1, ""])
  assert.match(stderr, pattern)
}
const save = (name, value) => {
  const path = join(home, name)
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value))
  return path
}
const fact = (run, id, name = "Local cache") => run.nodes.find(node => [node.id, node.label].includes(id)).facts.find(([key]) => key === name)?.[1]
const files = folder => Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name)).sort().map(path => [path, createHash("sha256").update(readFileSync(path)).digest("hex")]))

// ---- Build cache

const key = letter => letter.repeat(64)
const storedAt = "2026-12-24T04:36:06.111Z"
const shard = (folder, id, entry = {}) => {
  mkdirSync(join(folder, id.slice(0, 2)), { recursive: true })
  const path = join(folder, id.slice(0, 2), id + ".json")
  writeFileSync(path, typeof entry === "string" ? entry : JSON.stringify({ key: id, target: "Shell.Test", label: "//:api", exitOk: true,
    output: { stdout: "PRIVATE OUTPUT" }, storedAt, ...entry }))
  return path
}
const store = () => mkdtempSync(join(home, "store-"))
const row = (label, status, id) => ({ label, target: "Shell.Test", status, durationMs: 5, ...(id ? { key: id } : {}) })
const report = { verb: "test", pattern: "//...", ok: true, startedAt: Date.parse("2026-12-24T04:36:10Z"), durationMs: 500,
  results: [row("//:api", "hit", key("a")), row("//:web", "hit", key("b")), row("//:docs", "skipped")] }

test("a build reports what the cache holds now and leaves what happened alone", () => {
  const cache = store()
  shard(cache, key("a"))
  const before = files(cache), { run } = inspected(save("report.json", report), "--cache", cache)
  assert.equal(fact(run, "//:api"), "Present · stored 2026-12-24 04:36 UTC")
  // Evicted since, and still a recorded hit.
  assert.equal(fact(run, "//:web"), "Not present")
  assert.equal(run.nodes.find(node => node.id === "//:web").state, "read")
  assert.equal(fact(run, "//:docs"), undefined)
  assert.deepEqual(run.counts, { read: 2, skipped: 1 })
  assert.match(run.notes[0], /^Local cache checked .* UTC\.$/)
  assert.deepEqual(files(cache), before)
})

test("an entry present now never turns a rerun into a hit, and a later entry is named", () => {
  const cache = store()
  shard(cache, key("a"), { storedAt: "2026-12-25T00:00:00.000Z" })
  const ran = inspected(save("ran.json", { ...report, results: [row("//:api", "ran", key("a"))] }), "--cache", cache).run
  assert.equal(ran.nodes[0].state, "ran")
  assert.equal(fact(ran, "//:api"), "Present · stored 2026-12-25 00:00 UTC")
  assert.equal(fact(inspected(save("later.json", report), "--cache", cache).run, "//:api"),
    "Present · stored 2026-12-25 00:00 UTC, after this build")
})

test("a cache that matches nothing proves no absence", () => {
  const { run } = inspected(save("report.json", report), "--cache", store())
  assert.deepEqual(["//:api", "//:web"].map(id => fact(run, id)), ["Unknown", "Unknown"])
  assert.match(run.notes[1], /absence proves nothing/)
})

test("linked, mislabeled, failed, malformed and oversized entries are refused", () => {
  const cache = store(), outside = save("outside.json", readFileSync(shard(store(), key("b")), "utf8"))
  shard(cache, key("a"))
  const at = id => { mkdirSync(join(cache, id.slice(0, 2)), { recursive: true }); return join(cache, id.slice(0, 2), id + ".json") }
  symlinkSync(outside, at(key("b")))
  linkSync(outside, at(key("c")))
  shard(cache, key("d"), { label: "//:other" })
  shard(cache, key("e"), { exitOk: false })
  shard(cache, key("f"), "{oops")
  shard(cache, key("1"), " ".repeat(16 * 1024 * 1024 + 1))
  const elsewhere = store()
  shard(elsewhere, key("2"))
  symlinkSync(join(elsewhere, "22"), join(cache, "22"))
  const ids = [..."abcdef12"], results = ids.map(id => ({ ...row("//:api", "hit", key(id)) }))
  const states = ids.map((id, i) => {
    const { run } = inspected(save("one.json", { ...report, results: [results[i]] }), "--cache", cache)
    return fact(run, "//:api").replace("Entry refused · ", "")
  })
  assert.deepEqual(states, ["Present · stored 2026-12-24 04:36 UTC", "symbolic link or shared file", "symbolic link or shared file",
    "belongs to another target", "not a cache entry", "not a cache entry", "too large", "symbolic link or shared file"])
})

test("a key shaped like a path stays inside the cache", () => {
  const cache = store(), hostile = "../../outside"
  shard(cache, key("a"))
  save("outside.json", { key: hostile, target: "Shell.Test", label: "//:web", exitOk: true, output: null, storedAt })
  const { run } = inspected(save("hostile.json", { ...report, results: [row("//:api", "hit", key("a")), row("//:web", "hit", hostile)] }), "--cache", cache)
  assert.equal(fact(run, "//:web"), "Not present")
})

test("the graph is embedded, and stored output never is", () => {
  const cache = store()
  shard(cache, key("a"))
  const graph = save("graph.json", { format: "text", targets: report.results.map(({ label }) => ({ label })), edges: [{ from: "//:web", to: "//:api", kind: "data" }] })
  const secret = { ...report, cta: "PRIVATE CTA", results: report.results.map(item => ({ ...item, output: "PRIVATE ROW", error: "at /Users/sam/repo/a.ts" })) }
  const { raw, run } = inspected(save("secret.json", secret), "--cache", cache, "--graph", graph)
  assert.equal(run.graph, true)
  assert.deepEqual(run.nodes.find(node => node.id === "//:web").dependsOn, ["//:api"])
  assert.doesNotMatch(raw, /PRIVATE|\/Users/)
  const small = save("small.json", { format: "text", targets: [{ label: "//:api" }], edges: [] })
  refused(/does not cover every target/, join(home, "secret.json"), "--cache", cache, "--graph", small)
})

// ---- Step cache

const change = (name, sql) => {
  const path = join(home, name)
  writeFileSync(path, readFileSync(state))
  const database = new DatabaseSync(path)
  database.exec(sql)
  database.close()
  return path
}
const compile = "incremental/compile"

test("a durable read is matched to its head and its exact recording event", () => {
  const before = files(home), { run } = inspected(save("warm.jsonl", toJsonl(warm)), "--db", state)
  assert.deepEqual(run.counts, { read: 3 })
  assert.equal(run.partial, false)
  for (const node of run.nodes) {
    assert.equal(fact(run, node.id), "Present · same record")
    assert.match(fact(run, node.id, "Original record"), /^Stored \d{4}-/)
  }
  // Reading left no journal or shared-memory file beside the database.
  const now = files(home)
  delete now[join(home, "warm.jsonl")]
  assert.deepEqual(now, before)
})

test("eviction, replacement and erased history are told apart", () => {
  const log = save("warm.jsonl", toJsonl(warm)), one = `key_digest = '${readEvidence(toJsonl(warm)).runs[0].nodes.find(node => node.label === compile).key}'`
  const seen = (name, sql) => {
    const { run } = inspected(log, "--db", change(name, sql))
    assert.deepEqual(run.counts, { read: 3 })
    return [fact(run, compile), fact(run, compile, "Original record")?.replace(/ \d.*/, "")]
  }
  assert.deepEqual(seen("evicted.sqlite", `DELETE FROM flows_step_cache WHERE ${one}`), ["Evicted · original record kept", "Stored"])
  assert.deepEqual(seen("moved.sqlite", `UPDATE flows_step_cache SET recorded_run_id = 'later', recorded_event_seq = 7 WHERE ${one}`),
    ["Present · run later · event 7", "Stored"])
  assert.deepEqual(seen("gone.sqlite", `DELETE FROM flows_step_cache WHERE ${one}; DELETE FROM flows_step_cache_recorded WHERE ${one}`),
    ["Not present", "Not in this database"])
  assert.deepEqual(seen("empty.sqlite", "DELETE FROM flows_step_cache; DELETE FROM flows_step_cache_recorded"), ["Unknown", undefined])
})

test("two runs in one log keep their own records", () => {
  const { runs } = inspected(save("two.jsonl", toJsonl(cold) + toJsonl(edited)), "--db", state)
  assert.deepEqual(runs.map(run => run.counts), [{ ran: 3 }, { ran: 2, read: 1 }])
  assert.deepEqual(runs.flatMap(run => run.nodes.map(node => fact(run, node.id))), Array(6).fill("Present · same record"))
})

test("step results stay out of the file, and a gap in the log stays a gap", () => {
  const { raw } = inspected(save("cold.jsonl", toJsonl(cold)), "--db", state)
  assert.match(toJsonl(cold), /compile:/)
  assert.doesNotMatch(raw, /compile:|preview|result_json|meta_json/)
  const { run } = inspected(save("gap.jsonl", toJsonl({ events: warm.events.filter(event => event.kind !== "flows.engine.cache-provenance") }) + "{cut"), "--db", state)
  assert.equal(run.partial, true)
  assert.deepEqual(run.counts, { unknown: 3 })
})

test("a live database with an open writer is read consistently", () => {
  const path = change("live.sqlite", "PRAGMA journal_mode = WAL"), writer = new DatabaseSync(path)
  writer.exec("PRAGMA wal_autocheckpoint = 0; DELETE FROM flows_step_cache")
  try {
    const { run } = inspected(save("warm.jsonl", toJsonl(warm)), "--db", path)
    assert.equal(fact(run, compile), "Evicted · original record kept")
  } finally { writer.close() }
})

test("unusable input fails with one sentence and no output", () => {
  const cache = store(), log = save("warm.jsonl", toJsonl(warm)), build = save("report.json", report)
  refused(/^Usage:/, build)
  refused(/^Usage:/, build, "--cache", cache, "--db", state)
  refused(/needs --cache/, build, "--db", state)
  refused(/needs --db/, log, "--cache", cache)
  refused(/does not exist/, join(home, "missing.json"), "--cache", cache)
  refused(/not Smithers JSON/, save("bad.json", "{oops"), "--cache", cache)
  refused(/must name a build cache/, build, "--cache", build)
  refused(/could not be read/, log, "--db", save("not.sqlite", "not a database at all, just text"))
  const plain = join(home, "plain.sqlite"), other = new DatabaseSync(plain)
  other.exec("CREATE TABLE a (b)")
  other.close()
  refused(/no Smithers step cache/, log, "--db", plain)
  symlinkSync(state, join(home, "link.sqlite"))
  refused(/not a link/, log, "--db", join(home, "link.sqlite"))
  symlinkSync(cache, join(home, "link-cache"))
  refused(/must name a build cache/, build, "--cache", join(home, "link-cache"))
  const torn = change("torn.sqlite", "")
  writeFileSync(torn + "-wal", "pending")
  refused(/no -shm file/, log, "--db", torn)
  renameSync(torn + "-wal", torn + "-old")
})

test("an import with an unreadable snapshot is refused", () => {
  assert.throws(() => readEvidence(JSON.stringify({ ...report, cacheSnapshot: { version: 9 } })), /snapshot is not readable/)
})
