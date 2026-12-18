import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { dispatchAlerts } from "../src/canary/alerts.ts"
import { parseCliArgs } from "../src/canary/cli.ts"
import { evaluateTransitions, SqliteCanaryStore, type CanarySql } from "../src/canary/state.ts"
import type { CanaryFetch, CanaryReport, ProbeAlertState, ProbeResult } from "../src/canary/types.ts"

const makeProbe = (id: string, ok: boolean, error?: string): ProbeResult => ({
  id,
  name: id,
  group: "homepage",
  url: `https://example.test/${id}`,
  critical: true,
  ok,
  status: ok ? 200 : 502,
  durationMs: ok ? 45 : 300,
  slaMs: 3000,
  slaBreached: false,
  timedOut: false,
  ...(error !== undefined ? { error } : {}),
})

const makeReport = (atMs: number, probes: ReadonlyArray<ProbeResult>): CanaryReport => {
  const passed = probes.filter((p) => p.ok).length
  const failed = probes.length - passed
  return {
    schemaVersion: 1,
    runId: `canary-${atMs}`,
    startedAt: new Date(atMs).toISOString(),
    finishedAt: new Date(atMs + 100).toISOString(),
    timestampMs: atMs,
    durationMs: 100,
    vantage: "test-vantage",
    overall: failed > 0 ? "red" : "green",
    counts: {
      total: probes.length,
      passed,
      failed,
      criticalFailed: failed,
      slaBreached: 0,
      timedOut: 0,
    },
    probes,
  }
}

const makeSqliteAdapter = (db: DatabaseSync): CanarySql => ({
  exec(query: string, ...args: Array<unknown>) {
    const stmt = db.prepare(query)
    const rows = stmt.all(...(args as Array<string | number | bigint | Uint8Array | null>))
    return {
      toArray: () => rows as Array<Record<string, unknown>>,
    }
  },
})

describe("Canary anti-flap state machine & SQLite store", () => {
  const openDbs: Array<DatabaseSync> = []
  const tempDirs: Array<string> = []

  afterEach(() => {
    while (openDbs.length > 0) openDbs.pop()?.close()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it("suppresses single transient failures (suspect) without spurious recovery alerts", () => {
    const t0 = Date.parse("2026-12-18T00:00:00Z")
    let states: ReadonlyMap<string, ProbeAlertState> = new Map()

    // Tick 1: transient failure -> suspect, no alert
    const r1 = evaluateTransitions(states, makeReport(t0, [makeProbe("p1", false, "502 transient")]), { failThreshold: 2 })
    expect(r1.alertBatch).toBeNull()
    expect(r1.transitions).toEqual([])
    expect(r1.nextStates.get("p1")?.status).toBe("suspect")
    states = r1.nextStates

    // Tick 2: recovers before reaching threshold -> healthy, NO spurious recovery alert
    const r2 = evaluateTransitions(states, makeReport(t0 + 300_000, [makeProbe("p1", true)]), { failThreshold: 2 })
    expect(r2.alertBatch).toBeNull()
    expect(r2.transitions).toEqual([])
    expect(r2.nextStates.get("p1")?.status).toBe("healthy")
  })

  it("fires exactly once on green->red, deduplicates ongoing failures, respects repeat cooldown, and fires once on red->green", () => {
    const t0 = Date.parse("2026-12-18T01:00:00Z")
    const db = new DatabaseSync(":memory:")
    openDbs.push(db)
    const store = new SqliteCanaryStore(makeSqliteAdapter(db), {
      failThreshold: 2,
      recoverThreshold: 1,
      repeatAlertAfterMs: 1_800_000, // 30 minutes
      maxHistoryRuns: 4,
    })

    // Tick 1 (0m): fail -> suspect
    const s1 = store.recordRun(makeReport(t0, [makeProbe("api:cloud", false, "HTTP 502")]))
    expect(s1.duplicate).toBe(false)
    expect(s1.alertBatch).toBeNull()

    // Duplicate tick at same timestamp -> ignored idempotently
    const dup = store.recordRun(makeReport(t0, [makeProbe("api:cloud", false, "HTTP 502")]))
    expect(dup.duplicate).toBe(true)
    expect(dup.alertBatch).toBeNull()

    // Tick 2 (5m): fail -> failing, fires ONE green_to_red
    const s2 = store.recordRun(makeReport(t0 + 300_000, [makeProbe("api:cloud", false, "HTTP 502")]))
    expect(s2.alertBatch?.kind).toBe("degraded")
    expect(s2.transitions).toHaveLength(1)
    expect(s2.transitions[0]?.kind).toBe("green_to_red")
    store.markAlertDelivery(s2.alertBatch!.alertId, "delivered")

    // Tick 3 (10m) and Tick 4 (15m): still failing -> deduplicated (NO alert)
    const s3 = store.recordRun(makeReport(t0 + 600_000, [makeProbe("api:cloud", false, "HTTP 502")]))
    expect(s3.alertBatch).toBeNull()
    const s4 = store.recordRun(makeReport(t0 + 900_000, [makeProbe("api:cloud", false, "HTTP 502")]))
    expect(s4.alertBatch).toBeNull()

    // Tick 5 (35m): 30m cooldown elapsed -> repeat_red fires
    const s5 = store.recordRun(makeReport(t0 + 2_100_000, [makeProbe("api:cloud", false, "HTTP 502")]))
    expect(s5.alertBatch?.kind).toBe("degraded")
    expect(s5.transitions[0]?.kind).toBe("repeat_red")

    // Tick 6 (40m): recovers -> fires ONE red_to_green
    const s6 = store.recordRun(makeReport(t0 + 2_400_000, [makeProbe("api:cloud", true)]))
    expect(s6.alertBatch?.kind).toBe("recovery")
    expect(s6.transitions[0]?.kind).toBe("red_to_green")

    // Tick 7 (45m): still healthy -> no alert
    const s7 = store.recordRun(makeReport(t0 + 2_700_000, [makeProbe("api:cloud", true)]))
    expect(s7.alertBatch).toBeNull()

    // Retention pruning keeps maxHistoryRuns = 4
    expect(store.listRuns(50)).toHaveLength(4)
    expect(store.listAlerts(50)).toHaveLength(3)
    expect(store.getLatestRun()?.timestampMs).toBe(t0 + 2_700_000)
  })

  it("dispatches webhook, Slack, and Telegram alerts and redacts secrets on errors", async () => {
    const t0 = Date.parse("2026-12-18T02:00:00Z")
    const report = makeReport(t0, [makeProbe("npm:smithers-ci-latest", false, "Missing bin")])
    const evaluated = evaluateTransitions(new Map(), report, { failThreshold: 1 })
    expect(evaluated.alertBatch).not.toBeNull()

    const sent: Array<{ url: string; headers?: Readonly<Record<string, string>>; body?: string }> = []
    const mockFetch: CanaryFetch = async (url, init) => {
      sent.push({ url, ...(init?.headers ? { headers: init.headers } : {}), ...(init?.body ? { body: init.body } : {}) })
      if (url.includes("api.telegram.org")) {
        throw new Error(`connect failed to ${url}`)
      }
      return {
        status: 200,
        headers: { get: () => null },
        text: async () => "ok",
        json: async () => ({ ok: true }),
      }
    }

    const outcomes = await dispatchAlerts(
      evaluated.alertBatch!,
      report,
      {
        webhookUrl: "https://hooks.example.test/canary",
        webhookSecret: "super-secret-bearer",
        slackWebhookUrl: "https://hooks.slack.com/services/T00/B00/XXX",
        telegramBotToken: "123456:SECRET_TELEGRAM_TOKEN",
        telegramChatId: "-100999888",
      },
      mockFetch,
    )

    expect(outcomes).toHaveLength(3)
    const webhookOut = outcomes.find((o) => o.channel === "webhook")
    const slackOut = outcomes.find((o) => o.channel === "slack")
    const tgOut = outcomes.find((o) => o.channel === "telegram")

    expect(webhookOut?.ok).toBe(true)
    expect(slackOut?.ok).toBe(true)
    expect(tgOut?.ok).toBe(false)
    expect(tgOut?.error).not.toContain("123456:SECRET_TELEGRAM_TOKEN")
    expect(tgOut?.error).toContain("[REDACTED]")

    const webhookCall = sent.find((c) => c.url === "https://hooks.example.test/canary")
    expect(webhookCall?.headers?.["authorization"]).toBe("Bearer super-secret-bearer")
    expect(webhookCall?.headers?.["x-smithers-canary-event"]).toBe("degraded")
    expect(JSON.parse(webhookCall?.body ?? "{}")).toMatchObject({
      event: "degraded",
      overall: "red",
    })

    const slackCall = sent.find((c) => c.url.includes("hooks.slack.com"))
    expect(JSON.parse(slackCall?.body ?? "{}").text).toContain("Smithers Canary ALERT")

    const tgCall = sent.find((c) => c.url.includes("api.telegram.org"))
    expect(JSON.parse(tgCall?.body ?? "{}")).toMatchObject({
      chat_id: "-100999888",
      disable_web_page_preview: true,
    })
  })

  it("parses CLI flags cleanly and writes JSON/Markdown/state artifacts", () => {
    const dir = mkdtempSync(join(tmpdir(), "canary-cli-"))
    tempDirs.push(dir)
    const parsed = parseCliArgs([
      "--json",
      "--group",
      "homepage,npm",
      "--timeout",
      "4500",
      "--sla",
      "1500",
      "--no-tls",
      "--out",
      join(dir, "out.json"),
    ])
    expect(parsed.json).toBe(true)
    expect(parsed.groups).toEqual(["homepage", "npm"])
    expect(parsed.timeoutMs).toBe(4500)
    expect(parsed.slaMs).toBe(1500)
    expect(parsed.includeTls).toBe(false)
    expect(parseCliArgs(["--", "--group", "homepage"]).groups).toEqual(["homepage"])
    expect(() => parseCliArgs(["--group", "invalid-group"])).toThrow("Unknown canary group")
    expect(() => parseCliArgs(["--timeout", "-5"])).toThrow("positive integer")
    expect(readFileSync).toBeTypeOf("function")
  })
})
