import { parkedBatches } from "./parked.ts"
import { receiptId, receiptKey } from "../receipt.ts"
import { cloudChecks, probes } from "../checks.ts"
import type { Mail } from "./flow.ts"
import { publishedPackages } from "../../../.smithers/flows/release/published-packages.mjs"
import { funnelSummary, type FunnelStorage } from "../funnel.ts"

const minute = 60000
const day = 1440 * minute
const date = (time: number) => new Date(time).toISOString().slice(0, 10)
const base32 = "0123456789abcdefghjkmnpqrstvwxyz"
const maxBatch = 10
type Input = {
  list(options: { prefix: string; cursor?: string; limit: number }): Promise<{
    keys: Array<{ name: string; metadata?: { route?: string } | null }>
    list_complete: boolean
    cursor?: string
  }>
}
export type Sql = {
  exec<T extends Record<string, string | number>>(sql: string, ...args: (string | number)[]): { toArray(): T[] }
}
export interface Sources extends FunnelStorage, Mail {
  INQUIRIES: Input
  BUGS: Input
  ALERT_RECEIPT_SOURCE?: string
  CI_STATUS: { get?(key: string): Promise<string | null>; put(key: string, value: string, options: { expirationTtl: number }): Promise<void> }
  STREAM: { put(key: string, value: string, options: { expirationTtl: number }): Promise<void> }
  ALERT_EMAIL_MODE?: string
  EXTRA_PACKAGES?: string
  EXTRA_PACKAGES_2?: string
}
export type Letter = { id: string; subject: string; text: string }
type EventRow = { id: string; at: number; kind: string; detail: string }
type Sender = (letter: Letter) => Promise<string | { providerId: string }>
// Read only evidence for accepted batch IDs. Missing evidence stays unknown,
// and a failure supersedes delivery even if notifications arrive out of order.
async function reconcileWebhooks(sql: Sql, env: Sources, now: number, kind: "alert" | "inquiry") {
  const table = kind === "alert" ? "ci_alert_receipts" : "ci_waitlist_receipts"
  if (!env.CI_STATUS.get || !env.ALERT_EMAIL_TO) return
  const rows = sql.exec<{ batch: string; provider: string; state: string }>(
    `SELECT batch,provider,state FROM ${table}
     WHERE state!='failed' AND provider!='' AND due<=? AND accepted>? ORDER BY due,rowid LIMIT 4`,
    now, now - day
  ).toArray()
  for (const row of rows) {
    if (!receiptId.test(row.provider)) continue
    const key = await receiptKey(row.provider, env.ALERT_EMAIL_TO, kind)
    let state = row.state
    try {
      if (await env.CI_STATUS.get(key + ":failed") === "1") state = "failed"
      else if (row.state === "unknown" && await env.CI_STATUS.get(key + ":delivered") === "1") state = "delivered"
    } catch {
      // A transient KV failure must not interrupt the heartbeat or trigger a send.
    }
    const next = now + (state === "unknown" ? 2 : 15) * minute
    sql.exec(`UPDATE ${table} SET checked=CASE WHEN state!=? THEN ? ELSE checked END,
      state=?,due=? WHERE batch=?`, state, now, state, next, row.batch)
  }
}

// Poll only our own accepted incident and recovery IDs. No listing, redirects,
// message data in telemetry, or retries of the original send on read failures.
async function readReceipt(request: typeof fetch, env: Mail, id: string) {
  try {
    const response = await request("https://api.resend.com/emails/" + id, {
      headers: { authorization: "Bearer " + env.ALERT_EMAIL_API_KEY },
      redirect: "manual",
      signal: AbortSignal.timeout(3000)
    })
    if (!response.ok) {
      await response.body?.cancel()
      return response.status === 401 || response.status === 403 ? "denied" : "unknown"
    }
    const row = (await response.json()) as { id?: string; to?: unknown; last_event?: string }
    if (row.id !== id || !Array.isArray(row.to) || row.to.length !== 1 ||
        typeof row.to[0] !== "string" || row.to[0].trim().toLowerCase() !== env.ALERT_EMAIL_TO?.trim().toLowerCase())
      return "unknown"
    if (row.last_event === "delivered") return "delivered"
    if (["bounced", "failed", "complained", "suppressed"].includes(row.last_event ?? "")) return "failed"
    return "unknown"
  } catch {
    return "unknown"
  }
}

// Preserve valid pre-upgrade keys. Hash only new batches whose human-readable
// event identity cannot pass the channel schema. Never rekey a stored attempt.
async function batchKey(event: string) {
  const key = "ci/" + event
  if (/^[!-~]{1,256}$/.test(key)) return key
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(event))
  return "ci/batch/" + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}

export function packages(extra = ""): string[] {
  return [...new Set([...publishedPackages, ...extra.split(",").filter(Boolean)])].filter((name) =>
    /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]{0,159}$/.test(name)
  )
}

function init(sql: Sql) {
  sql.exec("CREATE TABLE IF NOT EXISTS ci_state(k TEXT PRIMARY KEY, v TEXT NOT NULL)")
  sql.exec(`CREATE TABLE IF NOT EXISTS ci_events(id TEXT PRIMARY KEY, at INTEGER, kind TEXT, detail TEXT,
    mirrored INTEGER DEFAULT 0, batch TEXT DEFAULT '')`)
  sql.exec(`CREATE TABLE IF NOT EXISTS ci_mail(id TEXT PRIMARY KEY, subject TEXT, body TEXT,
    status TEXT, started INTEGER DEFAULT 0, due INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0)`)
  sql.exec(`CREATE TABLE IF NOT EXISTS ci_alert_receipts(batch TEXT PRIMARY KEY, provider TEXT NOT NULL,
    accepted INTEGER NOT NULL, due INTEGER NOT NULL, state TEXT DEFAULT 'unknown', checked INTEGER DEFAULT 0)`)
  sql.exec("CREATE TABLE IF NOT EXISTS ci_waitlist(event TEXT PRIMARY KEY)")
  sql.exec(`CREATE TABLE IF NOT EXISTS ci_waitlist_receipts(batch TEXT PRIMARY KEY, provider TEXT NOT NULL,
    accepted INTEGER NOT NULL, due INTEGER NOT NULL, state TEXT DEFAULT 'unknown', checked INTEGER DEFAULT 0)`)
  sql.exec("CREATE INDEX IF NOT EXISTS ci_recent ON ci_events(at DESC, id DESC)")
  sql.exec("CREATE INDEX IF NOT EXISTS ci_batches ON ci_events(batch, kind, at)")
  sql.exec("CREATE INDEX IF NOT EXISTS ci_mirror ON ci_events(mirrored,at)")
  sql.exec("CREATE TABLE IF NOT EXISTS ci_checks(at INTEGER, name TEXT, ok INTEGER, ms INTEGER, PRIMARY KEY(at,name))")
}


// Only a private Worker binding can call the observer. No mail credentials,
// arbitrary message text or choice of recipient cross the RPC boundary.
export interface CanaryNotice {
  at: number
  recipientHash: string
  failed: string[]
  recovered: string[]
}

export async function queueCanary(sql: Sql, env: Mail & { ALERT_EMAIL_MODE?: string }, notice: CanaryNotice, now: number) {
  const activation = /^live:([a-z0-9-]{8,64})$/.exec(env.ALERT_EMAIL_MODE ?? "")
  if (!activation || !env.ALERT_EMAIL_TO || !env.ALERT_EMAIL_FROM || !env.ALERT_EMAIL_API_KEY) return false
  const { at, recipientHash, failed, recovered } = notice
  if (!Number.isSafeInteger(at) || at > now || at <= 0 || !Array.isArray(failed) || !Array.isArray(recovered)) return false
  const size = failed.length + recovered.length
  if (!size || size > 200 || ![...failed, ...recovered].every(id =>
    typeof id === "string" && /^[a-z0-9][a-z0-9:_./-]{0,95}$/.test(id))) return false
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.ALERT_EMAIL_TO.trim().toLowerCase()))
  if (recipientHash !== Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("")) return false
  init(sql)
  const verified = sql.exec("SELECT 1 FROM ci_state WHERE k=? AND v='accepted'", "mail-test:" + activation[1]).toArray()
  if (!verified.length) return false
  const id = "canary:" + at
  const detail = [
    "Cloudflare canary",
    ...(failed.length ? ["Failing: " + failed.join(", ")] : []),
    ...(recovered.length ? ["Recovered: " + recovered.join(", ")] : []),
    "Check the current verdict and alert queue with cloud-watch.mjs."
  ].join("\n")
  const existing = sql.exec<{ detail: string; status: string }>(
    "SELECT e.detail,coalesce(m.status,'pending') AS status FROM ci_events e LEFT JOIN ci_mail m ON m.id=e.batch WHERE e.id=?", id
  ).toArray()[0]
  if (existing) return existing.detail === detail && existing.status === "accepted"
  // A long-disconnected channel needs review before replaying old mail.
  if (now - at >= day) return false
  sql.exec("INSERT INTO ci_events(id,at,kind,detail) VALUES(?,?,?,?)", id, at, failed.length ? "incident" : "recovery", detail)
  return false
}

export function monitor(sql: Sql, env: Sources, send: Sender, now: number, request = fetch) {
  init(sql)
  const read = (key: string) => sql.exec<{ v: string }>("SELECT v FROM ci_state WHERE k=?", key).toArray()[0]?.v
  const save = (key: string, value: string) => sql.exec("INSERT OR REPLACE INTO ci_state VALUES(?,?)", key, value)
  const start = Number(read("start") ?? now)
  if (!read("start")) save("start", String(start))
  const event = (id: string, kind: string, detail: string, at = now) =>
    sql.exec("INSERT OR IGNORE INTO ci_events(id,at,kind,detail) VALUES(?,?,?,?)", id, at, kind, detail)
  const count = (query: string, ...params: (string | number)[]) =>
    sql.exec<{ n: number }>("SELECT count(*) n FROM " + query, ...params).toArray()[0].n

  function check(name: string, ok: boolean, ms: number) {
    if (sql.exec("SELECT 1 FROM ci_checks WHERE at=? AND name=?", now, name).toArray().length) return
    sql.exec("INSERT INTO ci_checks VALUES(?,?,?,?)", now, name, +ok, ms)
    const key = "state:" + name
    const prior = read(key) ?? "healthy"
    const next = ok ? "healthy" : prior === "healthy" ? "suspect" : "failed"
    if (next !== prior && (prior === "failed" || next === "failed")) {
      event(key + ":" + now, ok ? "recovery" : "incident", name + (ok ? " recovered" : " failed two checks"))
    }
    save(key, next)
  }

  // Start over on each completed traversal so even late-visible KV keys are seen.
  // KV holds all customer content. Only validated opaque receipt IDs leave it.
  async function inbox(prefix: "bug:" | "inquiry:", source: Input) {
    const cursor = read(prefix + "cursor")
    const page = await source.list({ prefix, limit: 500, ...(cursor ? { cursor } : {}) })
    for (const { name, metadata } of page.keys) {
      if (prefix === "bug:" && /^bug:[0-9a-hjkmnp-tv-z]{26}$/.test(name)) {
        const at = [...name.slice(4, 14)].reduce((acc, c) => acc * 32 + base32.indexOf(c), 0)
        if (at >= Math.max(start - 2 * minute, now - 90 * day) && at <= now + minute) event(name, "bug", name, at)
      } else if (prefix === "inquiry:" && /^inquiry:[0-9a-f]{64}$/.test(name)) {
        event(name, "inquiry", name)
        // Never open the inbox. Missing metadata cannot establish a waitlist signup.
        if (metadata?.route === "invitation") sql.exec("INSERT OR IGNORE INTO ci_waitlist VALUES(?)", name)
      }
    }
    save(prefix + "cursor", page.list_complete ? "" : (page.cursor ?? ""))
  }

  async function test(name: string, run: () => Promise<boolean>) {
    const before = Date.now()
    const ok = await run().catch(() => false)
    check(name, ok, Date.now() - before)
    return ok
  }

  const get = async (url: string) => {
    const response = await request(url, { signal: AbortSignal.timeout(6000), redirect: "manual" })
    if (!response.ok) throw Error("unavailable")
    return response
  }

  async function registry(name: string) {
    const etag = read("etag:" + name)
    const response = await request("https://registry.npmjs.org/" + name.replace("/", "%2f"), {
      signal: AbortSignal.timeout(4000),
      redirect: "manual",
      headers: etag ? { "If-None-Match": etag } : {}
    })
    if (etag && response.status === 304) return
    // Unpublished names are on the release roster before their first upload.
    if (response.status === 404) return
    if (!response.ok) throw Error("registry unavailable")
    const doc = (await response.json()) as {
      name?: string
      time?: Record<string, string>
      versions?: Record<string, unknown>
    }
    if (doc.name !== name || !doc.time || !doc.versions) throw Error("invalid registry response")
    for (const version of Object.keys(doc.versions)) {
      const at = Date.parse(doc.time[version])
      if (
        !Number.isFinite(at) ||
        at < Math.max(start, now - 90 * day) ||
        at > now + minute ||
        !/^[0-9][a-zA-Z0-9.+-]{0,99}$/.test(version)
      )
        continue
      const label = name + "@" + version
      event("npm:" + label, "npm", label, at)
    }
    const next = response.headers.get("ETag")
    if (next && next.length < 256) save("etag:" + name, next)
  }

  async function releases() {
    const all = packages([env.EXTRA_PACKAGES, env.EXTRA_PACKAGES_2].join(","))
    const offset = Number(read("npm-offset") ?? 0) % all.length
    const group = all.slice(offset, offset + 24)
    const began = Date.now()
    let unavailable = 0
    for (let i = 0; i < group.length; i += 4) {
      await Promise.all(
        group.slice(i, i + 4).map((name) =>
          registry(name).catch(() => {
            unavailable++
          })
        )
      )
    }
    save("npm-offset", String((offset + group.length) % all.length))
    save("npm-count", String(all.length))
    check("registry scan", unavailable === 0, Date.now() - began)
    save("npm-unavailable", String(unavailable))
    return unavailable === 0 ? "ok" : "partial"
  }

  async function health() {
    const probe = async (path: string, marker: string) =>
      (await (await get("https://ci.smithers.sh" + path)).text()).includes(marker)
    await Promise.all([
      ...cloudChecks.map(probe => test(probe.name, async () => {
        const response = await request(probe.url, { redirect: "manual", signal: AbortSignal.timeout(6000) })
        if ("signedOut" in probe) {
          await response.body?.cancel()
          return response.status === 401 && !!response.headers.get("content-type")?.includes("application/json")
        }
        if (response.status !== 200) return false
        const data = await response.json() as { ok?: boolean; service?: string }
        return data?.ok === true && (!("service" in probe) || data.service === probe.service)
      })),
      test("homepage and pinned CLI", async () => {
        const page = await (await get("https://ci.smithers.sh/")).text()
        const version = /smithers-ci@(\d+\.\d+\.\d+(?:-[\w-]+(?:\.[\w-]+)*)?)\s+--commits 10\b/.exec(page)?.[1]
        if (!version) return false
        const pkg = (await (await get("https://registry.npmjs.org/smithers-ci/" + version)).json()) as {
          bin?: Record<string, string>
        }
        return !!pkg.bin?.["smithers-ci"]
      }),
      test("default npm executable", async () => {
        const pkg = (await (await get("https://registry.npmjs.org/smithers-ci/latest")).json()) as {
          bin?: Record<string, string>
        }
        return !!pkg.bin?.["smithers-ci"]
      }),
      test("npm preview executables", async () => {
        const preview = async (name: string, command: string) => {
          const url = "https://registry.npmjs.org/" + name.replace("/", "%2f") + "/next"
          const pkg = await (await get(url)).json() as {
            name?: string
            version?: string
            bin?: Record<string, string>
            dependencies?: Record<string, string>
          }
          if (pkg.name !== name || !pkg.version || !pkg.bin?.[command]) throw Error("invalid npm preview")
          return pkg
        }
        const [cli, alias, ci] = await Promise.all([
          preview("@smthrs/cli", "smthrs"),
          preview("smthrs", "smthrs"),
          preview("smithers-ci", "smithers-ci")
        ])
        return [alias, ci].every((pkg) =>
          pkg.version === cli.version && pkg.dependencies?.["@smthrs/cli"] === cli.version
        )
      }),
      test("quickstart", () => probe("/docs/getting-started/quickstart", "smithers-ci@")),
      test("contact form", () => probe("/contact", "/api/inquiries")),
      test("inquiry validation", async () =>
        (
          await request("https://ci.smithers.sh/api/inquiries", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: "",
            redirect: "manual",
            signal: AbortSignal.timeout(6000)
          })
        ).status === 400),
      test("bug intake", async () => (await get("https://bugs.smithers.sh/healthz")).status === 200)
    ])
    await test("write error counters", async () => {
      const recent = await env.FUNNEL_DB.getByName("ci-write-errors").failures(now - day)
      // Include both overlapping buckets so the last fifteen minutes are
      // covered even immediately after a boundary. Counters outlive the event list.
      const routes = ["inquiry", "invitation", "measurement"].map((route) => {
        const rows = recent.filter((r) => r.route === route && r.bucket + 15 * minute > now - 15 * minute)
        return {
          route,
          count: rows.reduce((sum, r) => sum + r.count, 0),
          lastFailureAt: rows.length ? Math.max(...rows.map((r) => r.lastFailureAt ?? r.bucket)) : null
        }
      })
      save("write-errors", JSON.stringify({ at: now, routes }))
      for (const { bucket, route } of recent) {
        event(
          "write:" + route + ":" + bucket,
          "incident",
          route + " returned HTTP 503 in the 15-minute window starting " + new Date(bucket).toISOString()
        )
      }
      return true
    })
    await test("measurement", async () => {
      await funnelSummary(env, date(now))
      return true
    })
    return "ok"
  }

  async function digest() {
    // A missed 16:00 UTC trigger is caught up by the next invocation.
    const latest = Date.parse(date(now - 16 * 60 * minute)) - day
    const prior = read("report")
    const from = prior ? Date.parse(prior) + day : Date.parse(date(start))
    if (from > latest) return "not-due"
    const yesterday = date(from)
    const end = from + day
    const states = sql
      .exec<{ name: string; tests: number; errors: number; peak: number }>(
        "SELECT name, count(*) tests, sum(1-ok) errors, max(ms) peak FROM ci_checks WHERE at>=? AND at<? GROUP BY name ORDER BY name",
        end - day,
        end
      )
      .toArray()
    const lines = [
      "Smithers CI • " + yesterday + " UTC",
      start > end - day ? "Partial coverage. Monitoring began " + new Date(start).toISOString() : "",
      "Failed probes / samples and maximum elapsed milliseconds",
      ...states.map((r) => (r.name === "measurement" ? "summary storage" : r.name) + " " + r.errors + "/" + r.tests + " · " + r.peak + " ms"),
      "Expected scheduled samples per continuous minute probe: 1440/day.",
      "Tracked npm names: " + read("npm-count"),
      "Events by receipt or observation time"
    ]
    for (const kind of ["inquiry", "bug", "npm", "incident", "recovery"]) {
      lines.push(kind + " " + count("ci_events WHERE kind=? AND at>=? AND at<?", kind, end - day, end))
    }
    const failures = await Promise.resolve()
      .then(() => env.FUNNEL_DB.getByName("ci-write-errors").failures(from))
      .catch(() => null)
    for (const route of ["inquiry", "measurement", "invitation"]) {
      const errors = failures?.filter((r) => r.route === route && r.bucket < end).reduce((sum, r) => sum + r.count, 0)
      lines.push(route + " HTTP 503 responses " + (errors ?? "unavailable"))
    }
    const stats = await funnelSummary(env, yesterday).catch(() => null)
    // Current public pages deliberately ship no browser measurement producer.
    // Empty storage cannot establish traffic or conversion.
    lines.push("Browser measurement disabled. Visitor counts and conversions unknown.")
    lines.push(stats ? "Summary storage readable." : "Site metrics unavailable.")
    const downloads = await get("https://api.npmjs.org/downloads/point/" + yesterday + "/smithers-ci")
      .then((r) => r.json() as Promise<{ downloads?: number; start?: string }>)
      .catch(() => null)
    lines.push(
      "npm downloads (includes automation) " +
        (downloads?.start === yesterday && Number.isSafeInteger(downloads?.downloads) ? downloads.downloads : "unavailable")
    )
    lines.push("Email batches awaiting confirmation " + count("ci_mail WHERE status!='accepted'"))
    event("daily:" + yesterday, "daily", lines.join("\n"))
    save("report", yesterday)
    return stats ? "ok" : "partial"
  }

  // A verification request pauses the normal outbox. Even a lost response
  // must not trigger another test email. The operator reconciles that case.
  const configured = Boolean(env.ALERT_EMAIL_API_KEY?.trim() && env.ALERT_EMAIL_FROM?.trim() && env.ALERT_EMAIL_TO?.trim())
  async function mailGate() {
    const mode = env.ALERT_EMAIL_MODE
    if (mode !== undefined) save("mail-gated", "yes")
    if (!configured) return "unconfigured"
    if (mode === undefined && !read("mail-gated")) return "standard"
    const match = /^(verify|live):([a-z0-9-]{8,64})$/.exec(mode ?? "")
    if (!match) return "held"
    const [, action, id] = match
    const key = "mail-test:" + id
    const previous = read(key)
    if (action === "verify") {
      if (previous) return previous
      save(key, "review")
      const check = await send({
        id: "ci/check/" + id,
        subject: "Smithers CI · delivery check " + id,
        text: "One internal delivery check. Normal alerts remain paused until the operator confirms receipt."
      }).catch(() => "review")
      const result = typeof check === "string" ? check : "accepted"
      if (result === "unconfigured") sql.exec("DELETE FROM ci_state WHERE k=?", key)
      else save(key, result)
      return result
    }
    if (previous !== "accepted") return "held"
    if (!read("mail-live:" + id)) {
      // Keep pre-activation incidents in the stream for review. Never
      // suppress human receipts, releases, digests or ambiguous attempts.
      sql.exec(
        `UPDATE ci_mail SET status='review'
        WHERE started=0 AND status IN ('pending','unconfigured')
        AND id IN (SELECT batch FROM ci_events WHERE kind IN ('incident','recovery') AND at<?)`,
        now
      )
      save("mail-live:" + id, "yes")
    }
    return "live"
  }

  async function delivery() {
    const rows = sql
      .exec<EventRow>("SELECT id,at,kind,detail FROM ci_events WHERE mirrored=0 ORDER BY at,id LIMIT 40")
      .toArray()
    for (const row of rows) {
      try {
        await env.STREAM.put("event:" + new Date(row.at).toISOString() + ":" + row.id, JSON.stringify(row), {
          expirationTtl: 90 * 86400
        })
        sql.exec("UPDATE ci_events SET mirrored=1 WHERE id=?", row.id)
      } catch {
        // A mirror failure must not block the independent email channel.
        break
      }
    }
    // A stable batch and body survive retries, including a lost provider response.
    for (const kind of ["incident", "recovery", "inquiry", "bug", "npm", "daily"]) {
      const pending = sql
        .exec<EventRow>(
          "SELECT id,at,kind,detail FROM ci_events WHERE batch='' AND kind=? ORDER BY at,id LIMIT ?",
          kind,
          kind === "daily" ? 1 : maxBatch
        )
        .toArray()
      if (!pending.length) continue
      const id = await batchKey(pending[0].id)
      const subject = "Smithers CI · " + kind + (pending.length > 1 ? " × " + pending.length : "")
      const text =
        pending.map((r) => new Date(r.at).toISOString() + " " + r.detail).join("\n") +
        (kind === "bug" || kind === "inquiry"
          ? "\nOpen the private inbox using the receipt above. No customer content is attached."
          : "")
      sql.exec("INSERT OR IGNORE INTO ci_mail(id,subject,body,status) VALUES(?,?,?,'pending')", id, subject, text)
      for (const row of pending) sql.exec("UPDATE ci_events SET batch=? WHERE id=?", id, row.id)
    }
    const mailMode = await mailGate()
    const enabled = mailMode === "standard" || mailMode === "live"
    const due = sql
      .exec<{ id: string; subject: string; body: string; started: number; attempts: number }>(
        "SELECT id,subject,body,started,attempts FROM ci_mail WHERE status NOT IN ('accepted','review','rejected','unauthorized') AND due<=? ORDER BY due,rowid LIMIT ?",
        now,
        enabled ? 3 : 0
      )
      .toArray()
    for (const row of due) {
      if (row.started && now - row.started >= 23 * 60 * minute) {
        sql.exec("UPDATE ci_mail SET status='review' WHERE id=?", row.id)
        continue
      }
      sql.exec("UPDATE ci_mail SET started=? WHERE id=?", row.started || now, row.id)
      save("last-attempt", String(now))
      const receipt = await send({ id: row.id, subject: row.subject, text: row.body }).catch(() => "unavailable")
      const result = typeof receipt === "string" ? receipt : "accepted"
      const status = result === "invalid_message" || result === "unauthorized" ? "rejected" : result
      if (status === "accepted") {
        save("last-accepted", String(now))
        const provider = typeof receipt !== "string" && receiptId.test(receipt.providerId) ? receipt.providerId : ""
        if (count("ci_events WHERE batch=? AND kind IN ('incident','recovery')", row.id)) {
          sql.exec("INSERT OR IGNORE INTO ci_alert_receipts(batch,provider,accepted,due) VALUES(?,?,?,?)",
            row.id, provider, now, now + minute)
        } else if (count("ci_events e JOIN ci_waitlist w ON w.event=e.id WHERE e.batch=?", row.id)) {
          // Preserve inquiry batching, body and idempotency keys. Never poll customer notices via the send API.
          sql.exec("INSERT OR IGNORE INTO ci_waitlist_receipts(batch,provider,accepted,due) VALUES(?,?,?,?)",
            row.id, provider, now, now + minute)
        }
      }
      if (status === "rejected") save("last-refusal", result)
      const next = status === "unconfigured" ? 5 * minute : Math.min(60, 2 ** Math.min(row.attempts, 6)) * minute
      sql.exec(
        "UPDATE ci_mail SET status=?,started=?,attempts=attempts+1,due=? WHERE id=?",
        status,
        status === "unconfigured" ? row.started : row.started || now,
        now + next,
        row.id
      )
      console.info("ci.observe.mail", { status, code: result, attempt: row.attempts + 1 })
    }
    // Give sends priority. One lookup per idle tick, for at most a day.
    // A sending-only key is normal. Stop polling for a day on access denial.
    const blockedUntil = () => Number(read("receipt-denied-until") ?? 0)
    const webhook = env.ALERT_RECEIPT_SOURCE === "webhook"
    if (enabled && webhook) {
      await reconcileWebhooks(sql, env, now, "alert")
      await reconcileWebhooks(sql, env, now, "inquiry")
    } else if (enabled && due.length === 0 && blockedUntil() <= now) {
      const row = sql.exec<{ batch: string; provider: string; accepted: number }>(
        `SELECT batch,provider,accepted FROM ci_alert_receipts
          WHERE state='unknown' AND provider!='' AND due<=? AND accepted>? ORDER BY due,rowid LIMIT 1`,
        now, now - day
      ).toArray()[0]
      if (row && receiptId.test(row.provider)) {
        const state = await readReceipt(request, env, row.provider)
        if (state === "denied") save("receipt-denied-until", String(now + day))
        const interval = now - row.accepted < 10 * minute ? 2 * minute : 60 * minute
        sql.exec("UPDATE ci_alert_receipts SET state=?,checked=?,due=? WHERE batch=?",
          state === "denied" ? "unknown" : state, now, now + interval, row.batch)
      }
    }
    const alertReceipts = sql.exec(
      `SELECT count(*) tracked, count(*) FILTER (WHERE state='delivered') delivered,
        count(*) FILTER (WHERE state='failed') failed, count(*) FILTER (WHERE state='unknown') unconfirmed,
        min(accepted) FILTER (WHERE state='unknown') oldestUnconfirmedAt,
        max(checked) FILTER (WHERE state='delivered') lastDeliveryObservedAt FROM ci_alert_receipts`
    ).toArray()[0]
    // One tagged request per opaque key, even in a batch with consulting inquiries.
    // Keep all unresolved history. Only an eligible accepted receipt can become overdue.
    const waitlist = sql.exec(
      `WITH notices AS (
         SELECT e.at,e.batch,m.status,coalesce(r.state,'unknown') state,
           CASE WHEN ? AND r.provider!='' AND r.accepted>? AND r.state='unknown'
             THEN r.accepted END trackableAt
         FROM ci_waitlist w JOIN ci_events e ON w.event=e.id
         LEFT JOIN ci_mail m ON m.id=e.batch LEFT JOIN ci_waitlist_receipts r ON r.batch=e.batch
       )
       SELECT count(*) observed, min(at) firstObservedAt, count(DISTINCT nullif(batch,'')) batches,
         count(*) FILTER (WHERE status='accepted') accepted,
         count(*) FILTER (WHERE state='delivered') delivered,
         count(*) FILTER (WHERE state='failed') failed,
         count(*) FILTER (WHERE status='accepted' AND state='unknown' AND trackableAt IS NULL) unverifiable,
         min(trackableAt) oldestTrackableAt, min(at) FILTER (WHERE state='unknown') oldestUnconfirmedAt
       FROM notices`,
      Number(Boolean(enabled && webhook && env.ALERT_EMAIL_TO && env.CI_STATUS.get)), now - day
    ).toArray()[0]
    const queued = count("ci_mail WHERE status!='accepted'")
    const review = count("ci_mail WHERE status='review'")
    const failed = sql
      .exec<{ k: string }>("SELECT k FROM ci_state WHERE k LIKE 'state:%' AND v='failed'")
      .toArray()
      .map((x) => x.k.slice(6))
    const totals = sql.exec<{ attempted: number; accepted: number }>(
      "SELECT coalesce(sum(attempts),0) attempted, count(*) FILTER (WHERE status='accepted') accepted FROM ci_mail"
    ).toArray()[0]
    const oldest = sql.exec<{ at: number }>(
      "SELECT e.at FROM ci_events e JOIN ci_mail m ON e.batch=m.id WHERE m.status!='accepted' ORDER BY e.at LIMIT 1"
    ).toArray()[0]?.at
    const sender = {
      configured, held: !enabled, verified: mailMode === "live", ...totals,
      lastAttemptAt: Number(read("last-attempt")) || null,
      lastAcceptedAt: Number(read("last-accepted")) || null,
      oldestOutstandingAt: oldest ?? null,
      lastRefusal: read("last-refusal") ?? null
    }
    const writes = JSON.parse(read("write-errors") ?? "null")
    const heartbeat = {
      sender,
      parked: parkedBatches(sql),
      waitlist,
      alertReceipts: { ...alertReceipts, source: webhook ? "webhook" : "api", readDenied: blockedUntil() > now },
      writeErrors: writes?.at === now ? writes : null,
      browserMeasurement: "disabled",
      at: now,
      since: start,
      mailMode,
      queued,
      review,
      failed,
      packages: Number(read("npm-count") || 0),
      unmirrored: count("ci_events WHERE mirrored=0")
    }
    const recent = sql.exec<EventRow>("SELECT id,at,kind,detail FROM ci_events ORDER BY at DESC,id DESC LIMIT 50").toArray()
    const lastReport = sql
      .exec<EventRow>("SELECT id,at,kind,detail FROM ci_events WHERE kind='daily' ORDER BY at DESC LIMIT 1")
      .toArray()[0]
    const statuses = sql
      .exec<{ status: string; n: number }>("SELECT status, count(*) n FROM ci_mail GROUP BY status")
      .toArray()
    const checks = sql
      .exec<{ name: string; ok: number; ms: number }>("SELECT name,ok,ms FROM ci_checks WHERE at=? ORDER BY name", now)
      .toArray()
    const scan = { unavailable: Number(read("npm-unavailable") ?? 0), offset: Number(read("npm-offset") ?? 0) }
    const publicChecks = checks.filter((c) => probes.includes(c.name))
    const published = await env.CI_STATUS.put("health", JSON.stringify({ at: now, checks: publicChecks }), {
      expirationTtl: 3600
    }).then(
      () => true,
      () => false
    )
    check("publish CI status", published, 0)
    await env.STREAM.put(
      "heartbeat",
      JSON.stringify({ ...heartbeat, checks, statuses, recent, lastReport, current: null, scan }),
      { expirationTtl: 7 * 86400 }
    )
    sql.exec("DELETE FROM ci_checks WHERE at<?", now - 9 * day)
    sql.exec(
      "DELETE FROM ci_events WHERE at<? AND mirrored=1 AND batch IN (SELECT id FROM ci_mail WHERE status='accepted')",
      now - 91 * day
    )
    sql.exec(
      "DELETE FROM ci_mail WHERE status='accepted' AND started<? AND id NOT IN (SELECT batch FROM ci_events)",
      now - 91 * day
    )
    sql.exec("DELETE FROM ci_alert_receipts WHERE batch NOT IN (SELECT id FROM ci_mail)")
    sql.exec("DELETE FROM ci_waitlist_receipts WHERE batch NOT IN (SELECT id FROM ci_mail)")
    sql.exec("DELETE FROM ci_waitlist WHERE event NOT IN (SELECT id FROM ci_events)")
    return queued ? "pending" : "ok"
  }
  return {
    intake: async () =>
      (
        await Promise.all([
          test("inquiry inbox", async () => {
            await inbox("inquiry:", env.INQUIRIES)
            return true
          }),
          test("bug inbox", async () => {
            await inbox("bug:", env.BUGS)
            return true
          })
        ])
      ).every(Boolean)
        ? "ok"
        : "partial",
    releases,
    health,
    digest,
    delivery
  }
}
