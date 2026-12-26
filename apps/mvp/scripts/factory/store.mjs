import { DatabaseSync } from "node:sqlite"
import { join } from "node:path"
import { readFileSync } from "node:fs"
import { filePath } from "../../../../.smithers/flows/factory/recipe.ts"
import { stackPath } from "./repository.mjs"
import { editionOf, build, toolchain as toolchainValue } from "./build.mjs"

function seed(manifest) {
  if (manifest.version !== 1 || !Array.isArray(manifest.changes) || manifest.changes.length > 64)
    throw new Error("Invalid stack")
  const ids = new Set()
  const paths = new Set()
  return manifest.changes.map((c, order) => {
    if (
      typeof c.id !== "string" ||
      !/^[a-z][a-z0-9-]{0,47}$/.test(c.id) ||
      ids.has(c.id) ||
      ["all", "constructor", "prototype"].includes(c.id) ||
      typeof c.title !== "string" ||
      !c.title.trim() ||
      typeof c.spec !== "string" ||
      !c.spec.trim() ||
      typeof c.output !== "string" ||
      !Array.isArray(c.sources ?? []) ||
      !Array.isArray(c.commits ?? []) ||
      (c.commits ?? []).some((sha) => typeof sha !== "string" || !/^[a-f0-9]{40,64}$/.test(sha)) ||
      (c.sources ?? []).some((path) => typeof path !== "string" || !filePath(path)) ||
      !Array.isArray(c.needs ?? []) ||
      (c.needs ?? []).some((id) => !ids.has(id)) ||
      (c.declaration !== undefined &&
        (!["paths", "files"].includes(c.declaration) ||
          !c.spec.startsWith("collect ") ||
          (c.indent !== undefined && (!Number.isInteger(c.indent) || c.indent < 2 || c.indent > 32)) ||
          (c.wrapper !== undefined &&
            (c.declaration !== "files" ||
              typeof c.wrapper !== "string" ||
              !/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(c.wrapper) ||
              c.wrapper.length > 80)) ||
          ![c.witness, c.start, c.end].every((s) => typeof s === "string" && s.length > 0) ||
          !filePath(c.witness))) ||
      paths.has(filePath(c.output).toLowerCase()) ||
      JSON.stringify(c).length > 16000
    )
      throw new Error("Invalid change or dependency")
    ids.add(c.id)
    const path = c.output.toLowerCase()
    if ([...paths].some((p) => path.startsWith(p + "/") || p.startsWith(path + "/")))
      throw new Error("File and directory overlap")
    paths.add(path)
    const allowed = [
      "id",
      "title",
      "output",
      "spec",
      "summary",
      "sources",
      "scope",
      "contains",
      "target",
      "declaration",
      "indent",
      "wrapper",
      "witness",
      "start",
      "end",
      "commits",
      "needs"
    ]
    const row = Object.fromEntries(Object.entries(c).filter(([field]) => allowed.includes(field)))
    return { ...row, order, rev: 1, author: "Git" }
  })
}
export function openStore(repo, stack) {
  const db = new DatabaseSync(join(repo.dir, "factory.db"))
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS journal(seq INTEGER PRIMARY KEY, event TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS outputs(request TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(request,id));
    CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind,id));
    CREATE TABLE IF NOT EXISTS builds(id TEXT PRIMARY KEY, pid INTEGER, info TEXT NOT NULL, recipes TEXT NOT NULL);`)
  function atomic(fn) {
    db.exec("BEGIN IMMEDIATE")
    try {
      const result = fn()
      db.exec("COMMIT")
      return result
    } catch (e) {
      db.exec("ROLLBACK")
      throw e
    }
  }
  const put = (kind, id, value) =>
    db
      .prepare("INSERT INTO records VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET value=excluded.value")
      .run(kind, id, JSON.stringify(value))
  const get = (kind, id) =>
    JSON.parse(db.prepare("SELECT value FROM records WHERE kind=? AND id=?").get(kind, id)?.value ?? "null")
  const list = (kind) =>
    db
      .prepare("SELECT value FROM records WHERE kind=? ORDER BY rowid")
      .all(kind)
      .map((r) => JSON.parse(r.value))
  function hydrate(info) {
    const files = db.prepare("SELECT id,body FROM outputs WHERE request=?").all(info.request)
    const byId = new Map(files.map(({ id, body }) => [id, body]))
    for (const step of info.rows ?? []) if (byId.has(step.id)) step.body = byId.get(step.id)
    return info
  }
  // Only the newest run needs full files. Keep older output bytes on disk until a run is opened.
  const recent = () => {
    const runs = []
    for (const row of db.prepare("SELECT info FROM builds ORDER BY rowid DESC LIMIT 60").iterate()) {
      const info = JSON.parse(row.info)
      runs.push(runs.length ? info : hydrate(info))
    }
    return runs
  }
  const seq = () => db.prepare("SELECT COALESCE(MAX(seq),0) AS n FROM journal").get().n
  const record = (change) => {
    put("changes", change.id, change)
    put("revisions", change.id + "@" + change.rev, change)
  }
  atomic(() => {
    if (!get("internal", "seed")) {
      const tree = repo.snapshot(repo.head())
      const source = stack ? readFileSync(stack, "utf8") : tree.files.has(stackPath) ? tree.read(stackPath) : null
      if (source) seed(JSON.parse(source)).forEach(record)
      put("internal", "seed", { base: tree.sha })
    }
  })
  const details = (id) => {
    const row = db.prepare("SELECT info,recipes FROM builds WHERE id=?").get(id)
    if (!row) throw new Error("Run not found")
    return { ...hydrate(JSON.parse(row.info)), changes: JSON.parse(row.recipes) }
  }
  function update(info, pid) {
    db.prepare("UPDATE builds SET info=?,pid=? WHERE id=? AND pid IS NOT NULL").run(
      JSON.stringify(info),
      pid,
      info.request
    )
  }
  function finish(info) {
    atomic(() => {
      if (!db.prepare("SELECT 1 FROM builds WHERE id=? AND pid=?").get(info.request, process.pid)) return
      const insert = db.prepare("INSERT INTO outputs VALUES(?,?,?)")
      const rows = info.rows.map(({ body, ...step }) => {
        if (body !== undefined) insert.run(info.request, step.id, body)
        return step
      })
      update({ ...info, rows }, null)
    })
  }
  function recover() {
    for (const row of db.prepare("SELECT info,pid FROM builds WHERE pid IS NOT NULL").all()) {
      const item = JSON.parse(row.info)
      // A PID can be recycled. The gate itself times out after two minutes.
      let abandoned = Date.now() - (item.progressAt ?? item.at) > 10 * 60 * 1000
      try {
        process.kill(row.pid, 0)
      } catch (e) {
        if (e.code === "ESRCH") abandoned = true
        else if (e.code !== "EPERM") throw e
      }
      if (abandoned) {
        update(
          {
            ...item,
            ended: Date.now(),
            state: "Failed",
            error: "The build host stopped. Start a new run to reuse completed steps."
          },
          null
        )
      }
    }
  }
  function snapshot() {
    const base = repo.head()
    return atomic(() => {
      recover()
      const changes = list("changes").sort((a, b) => a.order - b.order)
      const edition = editionOf(base, changes)
      const runs = recent()
      const latest = runs[0]
      const reviews = list("reviews")
      const outputs = new Map(latest?.rows?.map((r) => [r.id, r]))
      const stale = new Set()
      const artifacts = changes.map((c) => {
        const row = outputs.get(c.id)
        const old = latest?.base !== base || row?.rev !== c.rev || (c.needs ?? []).some((id) => stale.has(id))
        if (old) stale.add(c.id)
        const accepted = row?.seal && reviews.some((r) => r.seal === row.seal && r.id === c.id)
        const state =
          latest?.state === "Running"
            ? "Running"
            : row?.error && !old
              ? "Failed"
              : old || latest?.state !== "Passed" || latest?.toolchain !== toolchainValue
                ? "Draft"
                : accepted
                  ? "Accepted"
                  : "Review"
        return { id: c.id, rev: c.rev, state, ...(!old && row ? row : {}) }
      })
      return {
        base,
        edition,
        name: repo.name,
        seq: seq(),
        changes,
        reviews,
        runs,
        artifacts,
        revisions: list("revisions")
      }
    })
  }
  const pending = new Set()
  function persist(receipt, context) {
    const row = receipt.output
    const tag = receipt.cause.nodeId
    const job = atomic(() => {
      if (seq() !== context.seq || repo.head() !== context.base)
        throw new Error("Repository changed. Reload and try again.")
      db.prepare("INSERT INTO journal VALUES(?,?)").run(receipt.journalSeq, JSON.stringify(receipt))
      if (tag === "factory/create" || tag === "factory/amend") record(row)
      if (tag === "factory/approve") {
        const latest = JSON.parse(
          db.prepare("SELECT info FROM builds ORDER BY rowid DESC LIMIT 1").get()?.info ?? "null"
        )
        if (latest?.state !== "Passed" || !latest.rows.some((r) => r.seal === row.seal && r.id === row.id))
          throw new Error("Evidence changed")
        put("reviews", row.id, row)
      }
      if (tag === "factory/rebuild") {
        if (db.prepare("SELECT 1 FROM builds WHERE id=?").get(row.request)) {
          if (details(row.request).edition !== row.edition) throw new Error("Request belongs to a different edition")
          return false
        }
        db.prepare("INSERT INTO builds VALUES(?,?,?,?)").run(
          row.request,
          process.pid,
          JSON.stringify(row),
          JSON.stringify(context.changes)
        )
        return true
      }
      return false
    })
    if (job) {
      const task = build(repo, row, context.changes, (stage, change) =>
        update({ ...row, stage, change, progressAt: Date.now() }, process.pid)
      )
        .then(finish)
        .catch((error) => update({ ...row, state: "Failed", error: error.message.slice(0, 800) }, null))
      pending.add(task)
      task.finally(() => pending.delete(task))
    }
  }
  const receipts = () =>
    db
      .prepare("SELECT event FROM journal ORDER BY seq DESC LIMIT 100")
      .all()
      .map(({ event }) => ({ receipt: JSON.parse(event).cause }))
  return { snapshot, details, persist, receipts, wait: () => Promise.all([...pending]), close: () => db.close() }
}
