#!/usr/bin/env node
/**
 * On-demand & CI CLI entrypoint for the Smithers Always-On Canary Pipeline.
 *
 * Runs with Node 26 native TypeScript stripping and zero external dependencies:
 *   node apps/sh/src/canary/cli.ts
 *   node apps/sh/src/canary/cli.ts --json
 *   node apps/sh/src/canary/cli.ts --group homepage,cloud-api --json
 */
import { DatabaseSync } from "node:sqlite"
import { appendFileSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { dirname } from "node:path"
import * as tls from "node:tls"
import { fileURLToPath } from "node:url"
import { drainAlerts } from "./alerts.ts"
import { formatCanaryMarkdown, formatCanaryText, runCanarySuite } from "./runner.ts"
import { SqliteCanaryStore } from "./state.ts"
import type { AlertDeliveryOutcome, CanaryGroup, CanaryReport, TlsProbeResult } from "./types.ts"

const VALID_GROUPS = new Set<CanaryGroup>([
  "homepage",
  "pricing-ci",
  "docs",
  "github",
  "npm",
  "cloud-api",
  "tls",
])

/** Verifies TLS handshake and peer certificate expiry in days via `node:tls`. */
export const checkTlsCertificate = (host: string, timeoutMs: number): Promise<TlsProbeResult> =>
  new Promise((resolve) => {
    let settled = false
    const done = (result: TlsProbeResult): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(result)
    }
    const socket = tls.connect({
      host,
      port: 443,
      servername: host,
      rejectUnauthorized: true,
    })
    socket.setTimeout(timeoutMs, () => {
      done({ ok: false, daysRemaining: null, error: `TLS handshake timed out after ${timeoutMs}ms for ${host}` })
    })
    socket.on("error", (err) => {
      done({ ok: false, daysRemaining: null, error: `TLS error for ${host}: ${err.message}` })
    })
    socket.on("secureConnect", () => {
      if (!socket.authorized) {
        done({
          ok: false,
          daysRemaining: null,
          error: `TLS peer unauthorized for ${host}: ${String(socket.authorizationError)}`,
        })
        return
      }
      const cert = socket.getPeerCertificate()
      if (!cert || typeof cert.valid_to !== "string") {
        done({ ok: false, daysRemaining: null, error: `Missing peer certificate valid_to for ${host}` })
        return
      }
      const expiresAt = Date.parse(cert.valid_to)
      if (!Number.isFinite(expiresAt)) {
        done({ ok: false, daysRemaining: null, error: `Unparseable certificate valid_to (${cert.valid_to}) for ${host}` })
        return
      }
      const daysRemaining = Math.floor((expiresAt - Date.now()) / 86_400_000)
      const subjectCn = typeof cert.subject?.CN === "string" ? cert.subject.CN : undefined
      done({
        ok: daysRemaining >= 0,
        daysRemaining,
        validTo: cert.valid_to,
        protocol: socket.getProtocol(),
        ...(subjectCn !== undefined ? { subject: subjectCn } : {}),
        ...(daysRemaining < 0 ? { error: `TLS certificate expired ${Math.abs(daysRemaining)} day(s) ago` } : {}),
      })
    })
  })

const USAGE = `Usage: node apps/sh/src/canary/cli.ts [options]

Options:
  --json                       Emit machine-readable JSON CanaryReport to stdout
  --group, --groups <list>     Comma-separated groups (homepage,pricing-ci,docs,github,npm,cloud-api,tls)
  --probe, --probes <list>     Comma-separated probe IDs to run
  --timeout <ms>               Override per-probe request timeout in ms
  --sla <ms>                   Override per-probe latency SLA threshold in ms
  --no-tls                     Skip node:tls peer certificate expiry probes
  --out <path>                 Write JSON report to file
  --markdown <path>            Write Markdown summary table to file
  --state-file <path>          Persist anti-flap state and channel outbox SQLite across CLI runs
  --notify                     Send transition alerts to configured Webhook/Slack/Telegram env vars
  --fail-threshold <n>         Consecutive failures before firing alert when using --state-file (default: 2)
  --recover-threshold <n>      Consecutive passes before firing recovery alert (default: 1)
  --vantage <name>             Set report vantage label (default: local-cli or github-actions)
  --advisory-exit-zero         Exit 0 even when one or more probes are red
  -h, --help                   Show this help message and exit 0
`

interface ParsedArgs {
  readonly help: boolean
  readonly json: boolean
  readonly groups: ReadonlyArray<CanaryGroup> | undefined
  readonly probeIds: ReadonlyArray<string> | undefined
  readonly timeoutMs: number | undefined
  readonly slaMs: number | undefined
  readonly includeTls: boolean
  readonly outPath: string | undefined
  readonly markdownPath: string | undefined
  readonly stateFile: string | undefined
  readonly notify: boolean
  readonly advisoryExitZero: boolean
  readonly vantage: string
  readonly failThreshold: number
  readonly recoverThreshold: number
}

const parsePositiveInt = (raw: string | undefined, flag: string): number => {
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`${flag} must be a positive integer, got ${String(raw)}`)
  }
  return n
}

export const parseCliArgs = (argv: ReadonlyArray<string>): ParsedArgs => {
  let help = false
  let json = false
  let groups: Array<CanaryGroup> | undefined
  let probeIds: Array<string> | undefined
  let timeoutMs: number | undefined
  let slaMs: number | undefined
  let includeTls = true
  let outPath: string | undefined
  let markdownPath: string | undefined
  let stateFile: string | undefined
  let notify = false
  let advisoryExitZero = false
  let vantage = process.env["GITHUB_ACTIONS"] === "true" ? "github-actions" : "local-cli"
  let failThreshold = 2
  let recoverThreshold = 1

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case "-h":
      case "--help":
        help = true
        break
      case "--":
        break
      case "--json":
        json = true
        break
      case "--no-tls":
        includeTls = false
        break
      case "--notify":
        notify = true
        break
      case "--no-fail":
      case "--advisory-exit-zero":
        advisoryExitZero = true
        break
      case "--group":
      case "--groups": {
        const raw = argv[++i] ?? ""
        const items = raw.split(",").map((s) => s.trim()).filter(Boolean)
        for (const item of items) {
          if (!VALID_GROUPS.has(item as CanaryGroup)) {
            throw new Error(`Unknown canary group: ${item} (valid: ${[...VALID_GROUPS].join(", ")})`)
          }
        }
        groups = items as Array<CanaryGroup>
        break
      }
      case "--probe":
      case "--probes": {
        const raw = argv[++i] ?? ""
        probeIds = raw.split(",").map((s) => s.trim()).filter(Boolean)
        break
      }
      case "--timeout":
        timeoutMs = parsePositiveInt(argv[++i], "--timeout")
        break
      case "--sla":
        slaMs = parsePositiveInt(argv[++i], "--sla")
        break
      case "--out":
        outPath = argv[++i]
        break
      case "--markdown":
        markdownPath = argv[++i]
        break
      case "--state-file":
        stateFile = argv[++i]
        break
      case "--vantage":
        vantage = argv[++i] || vantage
        break
      case "--fail-threshold":
        failThreshold = parsePositiveInt(argv[++i], "--fail-threshold")
        break
      case "--recover-threshold":
        recoverThreshold = parsePositiveInt(argv[++i], "--recover-threshold")
        break
      default:
        throw new Error(`Unknown argument: ${String(arg)}`)
    }
  }

  return {
    help,
    json,
    groups,
    probeIds,
    timeoutMs,
    slaMs,
    includeTls,
    outPath,
    markdownPath,
    stateFile,
    notify,
    advisoryExitZero,
    vantage,
    failThreshold,
    recoverThreshold,
  }
}

export const runCli = async (argv: ReadonlyArray<string>): Promise<number> => {
  const args = parseCliArgs(argv)
  if (args.help) {
    console.log(USAGE.trimEnd())
    return 0
  }
  if (args.notify && !args.stateFile) throw new Error("--notify requires --state-file for durable incident and delivery continuity")
  const report: CanaryReport = await runCanarySuite({
    groups: args.groups,
    probeIds: args.probeIds,
    timeoutOverrideMs: args.timeoutMs,
    slaOverrideMs: args.slaMs,
    includeTlsProbes: args.includeTls,
    tlsCheck: args.includeTls ? checkTlsCertificate : undefined,
    vantage: args.vantage,
    githubToken: process.env["GITHUB_TOKEN"] || process.env["GH_TOKEN"],
  })

  let pendingAlertCount = 0
  let alertDeliveries: ReadonlyArray<AlertDeliveryOutcome> = []
  if (args.stateFile) {
    mkdirSync(dirname(args.stateFile), { recursive: true })
    const lock = `${args.stateFile}.lock`
    mkdirSync(lock) // Fail closed on concurrent invocations or an unreconciled crashed owner.
    const db = new DatabaseSync(args.stateFile)
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE")
      const store = new SqliteCanaryStore({ exec(query, ...values) {
        const rows = db.prepare(query).all(...values as Array<string | number | null>)
        return { toArray: () => rows }
      } }, { failThreshold: args.failThreshold, recoverThreshold: args.recoverThreshold, maxHistoryRuns: 3 })
      store.recordRun(report)
      db.exec("COMMIT")
      if (args.notify) {
        alertDeliveries = await drainAlerts(store, report.timestampMs, {
          webhookUrl: process.env["CANARY_WEBHOOK_URL"],
          webhookSecret: process.env["CANARY_WEBHOOK_SECRET"],
          slackWebhookUrl: process.env["CANARY_SLACK_WEBHOOK_URL"],
          telegramBotToken: process.env["CANARY_TELEGRAM_BOT_TOKEN"],
          telegramChatId: process.env["CANARY_TELEGRAM_CHAT_ID"],
        })
      }
      pendingAlertCount = store.pendingCount()
    } finally { db.close(); rmSync(lock, { recursive: true }) }
  }

  if (args.outPath) {
    mkdirSync(dirname(args.outPath), { recursive: true })
    writeFileSync(args.outPath, JSON.stringify({ ...report, alertDeliveries, pendingAlertCount }, null, 2) + "\n", "utf8")
  }

  const markdown = formatCanaryMarkdown(report)
  if (args.markdownPath) {
    mkdirSync(dirname(args.markdownPath), { recursive: true })
    writeFileSync(args.markdownPath, markdown + "\n", "utf8")
  }

  const stepSummaryPath = process.env["GITHUB_STEP_SUMMARY"]
  if (stepSummaryPath) {
    appendFileSync(stepSummaryPath, markdown + "\n", "utf8")
  }

  if (args.json) {
    console.log(JSON.stringify({ ...report, pendingAlertCount, alertDeliveries }, null, 2))
  } else {
    console.log(formatCanaryText(report))
  }

  if (args.advisoryExitZero) return 0
  return report.overall === "green" && pendingAlertCount === 0 && alertDeliveries.every((d) => d.ok) ? 0 : 1
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exitCode = 2
    })
}
