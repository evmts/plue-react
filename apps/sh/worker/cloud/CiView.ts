import type { CiResult, CiRun } from "../../src/protocol/CiRun.ts"
import { maxProgressBytes, progress } from "../../src/protocol/CiProgress.ts"
import { digest, type Sql } from "./Cache.ts"
import type { TeamClassifierRow } from "./TeamClassifier.ts"

const noStore = { "cache-control": "private, no-store" }
const empty = (status: number, headers?: Record<string, string>) =>
  new Response(null, { status, headers: headers ? { ...noStore, ...headers } : noStore })

/** Only the host supplies box identity. This projection has no path to scheduling,
 * the verdict, machine lifecycle or the billing ledger. */
export function ciViews(sql: Sql, now: () => number) {
  sql.exec(`CREATE TABLE IF NOT EXISTS sh_ci_views (
    run TEXT PRIMARY KEY REFERENCES sh_ci_runs(run) ON DELETE CASCADE,
    started INTEGER NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL DEFAULT 0, rows TEXT)`)
  const start = (run: string) => {
    sql.exec("INSERT OR IGNORE INTO sh_ci_views(run,started) VALUES(?,?)", run, now())
  }
  const finish = (run: string, rows: TeamClassifierRow[] | undefined, plan?: unknown) => {
    const last = sql.exec("SELECT rows FROM sh_ci_views WHERE run=?", run).toArray()[0]?.rows
    const byLabel = new Map((last ? JSON.parse(String(last)) as CiResult[] : []).map(row => [row.label, row]))
    const needs = new Map((progress(JSON.stringify({ plan }) + "\n") ?? []).map(row => [row.label, row.needs]))
    const output = rows?.map(({ label, status, durationMs }) => {
      const view = byLabel.get(label)
      return { label, status, durationMs, needs: needs.get(label) ?? view?.needs, reason: view?.status === status ? view.reason : undefined }
    })
    sql.exec("UPDATE sh_ci_views SET rows=? WHERE run=?", output ? JSON.stringify(output) : null, run)
  }
  const upload = async (box: string, run: string, request: Request) => {
    const length = Number(request.headers.get("content-length"))
    if (request.method !== "POST" || !Number.isSafeInteger(length) || length <= 0 || length > maxProgressBytes) return empty(400)
    const offsetHeader = request.headers.get("x-progress-offset")
    const incremental = offsetHeader !== null
    let offset = 0
    if (incremental) {
      if (!/^\d+$/.test(offsetHeader)) return empty(400)
      offset = Number(offsetHeader)
      if (!Number.isSafeInteger(offset) || offset < 0 || offset + length > maxProgressBytes) return empty(400)
    }

    const current = sql.exec(`SELECT bytes,updated,rows FROM sh_ci_views JOIN sh_ci_runs USING(run)
      WHERE box=? AND run=? AND receipt IS NULL AND deadline>=?`, box, run, now()).toArray()[0]
    if (!current) return empty(404)
    const currentBytes = Number(current.bytes)

    if (incremental) {
      if (offset < currentBytes && offset + length <= currentBytes) {
        return empty(204, { "x-progress-next-offset": String(currentBytes) })
      }
      if (offset !== currentBytes) {
        return empty(409, { "x-progress-next-offset": String(currentBytes) })
      }
      if (now() - Number(current.updated) < 500) {
        return empty(429, { "x-progress-next-offset": String(currentBytes) })
      }
      const text = await request.text()
      if (!text.endsWith("\n") || new TextEncoder().encode(text).length !== length) return empty(400)
      const existingRows = current.rows ? (JSON.parse(String(current.rows)) as CiResult[]) : undefined
      const rows = progress(text, existingRows)
      if (!rows) return empty(400)
      const nextBytes = offset + length
      const updated = now()
      sql.exec(`UPDATE sh_ci_views SET rows=?, bytes=?, updated=? WHERE run=? AND bytes=?
        AND EXISTS (SELECT 1 FROM sh_ci_runs WHERE run=? AND box=? AND receipt IS NULL AND deadline>=?)`,
        JSON.stringify(rows), nextBytes, updated, run, currentBytes, run, box, updated)
      const after = sql.exec("SELECT bytes FROM sh_ci_views WHERE run=?", run).toArray()[0]
      if (Number(after?.bytes ?? -1) !== nextBytes) {
        return empty(409, { "x-progress-next-offset": String(Number(after?.bytes ?? currentBytes)) })
      }
      return empty(204, { "x-progress-next-offset": String(nextBytes) })
    }

    if (length <= currentBytes) return empty(204)
    if (now() - Number(current.updated) < 500) return empty(429)
    const text = await request.text()
    const rows = progress(text)
    if (!rows || new TextEncoder().encode(text).length !== length) return empty(400)
    sql.exec(`UPDATE sh_ci_views SET rows=?, bytes=?, updated=? WHERE run=? AND bytes<?
      AND EXISTS (SELECT 1 FROM sh_ci_runs WHERE run=? AND box=? AND receipt IS NULL AND deadline>=?)`,
      JSON.stringify(rows), length, now(), run, length, run, box, now())
    return empty(204)
  }
  const read = (box: string, requestId: string | null) => {
    const key = requestId === null ? null : digest(JSON.stringify([box, requestId.toLowerCase()]))
    const last = sql.exec(`SELECT r.run,r.receipt,r.deadline,v.started,v.rows FROM sh_ci_runs r
      JOIN sh_ci_views v USING(run) WHERE r.box=? AND r.expires>? AND (? IS NULL OR r.run=?)
      ORDER BY r.rowid DESC LIMIT 1`, box, now(), key, key).toArray()[0]
    if (!last) return empty(404)
    const result = last.receipt ? JSON.parse(String(last.receipt)) : undefined
    const status = result?.exitCode === 0 ? "passed" : result?.exitCode === 1 ? "failed" :
      result || now() > Number(last.deadline) ? "interrupted" : "running"
    const view: CiRun = {
      id: String(last.run), title: "Workspace checks", status,
      durationMs: result?.durationMs ?? Math.max(0, Math.min(now(), Number(last.deadline)) - Number(last.started)),
      results: last.rows && status !== "interrupted" ? JSON.parse(String(last.rows)) : [],
    }
    return Response.json(view, { headers: noStore })
  }
  return { start, finish, upload, read }
}

// A short-lived, best-effort relay. A slow viewer cannot delay a paid check.
// No URL, identity, command or credentials come from the browser.
export const relay = String.raw`
const fs = require("node:fs"), http = require("node:http")
const [file, run, limit] = process.argv.slice(1)
const parent = process.ppid, end = Date.now() + Number(limit) * 1000
let sent = 0, pending = false
function tick() {
  if (process.ppid !== parent || Date.now() >= end) process.exit(0)
  if (pending) return
  let fd
  try {
    fd = fs.openSync(file, fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
    const info = fs.fstatSync(fd)
    if (!info.isFile() || info.size > 524288 || info.size <= sent) return
    const deltaLen = info.size - sent
    const chunk = Buffer.allocUnsafe(deltaLen)
    const n = fs.readSync(fd, chunk, 0, deltaLen, sent)
    if (n <= 0) return
    const endIdx = chunk.lastIndexOf(10, n - 1)
    if (endIdx < 0) return
    const body = chunk.subarray(0, endIdx + 1)
    const req = http.request({hostname:"169.254.1.1", port:80, method:"POST", path:"/ci-progress/"+run,
      headers:{"content-length":body.length, "x-progress-offset":sent}}, res => {
      if (res.statusCode === 204) {
        const next = Number(res.headers["x-progress-next-offset"])
        sent = Number.isSafeInteger(next) && next > sent ? next : sent + body.length
      }
      else if (res.statusCode === 409) {
        const next = Number(res.headers["x-progress-next-offset"])
        if (Number.isSafeInteger(next) && next >= 0) sent = next
      }
      res.resume()
    })
    pending = true
    req.on("error", () => {}).on("close", () => { pending = false })
    req.setTimeout(1200, () => req.destroy())
    req.end(body)
  } catch {} finally { if (fd !== undefined) fs.closeSync(fd) }
}
setInterval(tick, 750)
tick()
`
