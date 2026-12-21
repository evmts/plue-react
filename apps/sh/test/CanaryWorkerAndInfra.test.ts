import { build } from "esbuild"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import * as Option from "effect/Option"
import { afterEach, describe, expect, it } from "vitest"
import { parse as parseYaml } from "yaml"
import { CANARY_CRON_SCHEDULE, canaryWorkerProps } from "../alchemy.canary.run.ts"
import { DEFAULT_CANARY_PROBES } from "../src/canary/probes.ts"
import type { CanaryFetch, CanaryResponseLike } from "../src/canary/types.ts"
import {
  CanaryMonitorCore,
  handleCanaryFetch,
  handleCanaryScheduled,
  type CanaryKvBinding,
  type CanaryWorkerEnv,
} from "../worker/CanaryCore.ts"

const makeSqliteAdapter = (db: DatabaseSync) => ({
  exec(query: string, ...args: Array<unknown>) {
    const stmt = db.prepare(query)
    const rows = stmt.all(...(args as Array<string | number | bigint | Uint8Array | null>))
    return { toArray: () => rows as Array<Record<string, unknown>> }
  },
})

const mockResp = (status: number, body: string, headersMap: Readonly<Record<string, string>> = {}): CanaryResponseLike => {
  const headers = new Headers(headersMap)
  return {
    status,
    headers: { get: (name: string) => headers.get(name) },
    text: async () => body,
    json: async () => JSON.parse(body),
    body: { cancel: async () => {} },
  }
}

describe("Canary Cloudflare Worker & Alchemy Infrastructure", () => {
  const dbs: Array<DatabaseSync> = []

  afterEach(() => {
    while (dbs.length > 0) dbs.pop()?.close()
  })

  it("wires scheduled crons, DO SQLite state, KV rolling snapshot, and admin-gated /run", async () => {
    const db = new DatabaseSync(":memory:")
    dbs.push(db)
    const kvData = new Map<string, string>()
    const kv: CanaryKvBinding = {
      get: async (key) => {
        const raw = kvData.get(key)
        return raw ? JSON.parse(raw) : null
      },
      put: async (key, value) => {
        kvData.set(key, value)
      },
    }

    const alertsSent: Array<string> = []
    let cloudHealthy = false
    const mockFetch: CanaryFetch = async (url) => {
      if (url === "https://hooks.example.test/canary") {
        alertsSent.push(url)
        return mockResp(200, "ok")
      }
      if (url === "https://api.smithers.sh/api/health") {
        return cloudHealthy
          ? mockResp(200, JSON.stringify({ ok: true }))
          : mockResp(502, "<html><title>502 Server Error</title></html>")
      }
      if (url === "https://ci.smithers.sh/") {
        return mockResp(200, "<html><title>Smithers CI</title><main>Smithers CI smithers-ci@1.0.0-rc.25 --commits 10</main></html>")
      }
      if (url === "https://smithers.sh/") {
        return mockResp(200, "<html><title>Smithers</title><main>Smithers CI</main></html>")
      }
      if (url === "https://smithers.sh/pricing") {
        return mockResp(200, "<html><title>Smithers Cloud waitlist</title>Join the waitlist https://ci.smithers.sh/invite</html>")
      }
      if (url === "https://smithers.sh/ci") {
        return mockResp(200, '<html><title>Smithers</title><div id="root"></div></html>')
      }
      if (url === "https://ci.smithers.sh/pricing") return mockResp(200, "<html>Local and self-hosted Smithers CI are free. Cloud is an invite-only private alpha. <a href=\"/invite\">Request an invite</a> to join the private waitlist. Joining the waitlist does not grant access.</html>")
      if (url === "https://ci.smithers.sh/ci") return mockResp(200, "<html>Smithers CI <a href=\"https://smithers.sh/ci\">Runs</a> <a href=\"/docs/getting-started/quickstart\">Start</a></html>")
      if (url === "https://ci.smithers.sh/status") return mockResp(200, "<html><title>Smithers CI and Cloud status</title><h1>Smithers CI and Cloud status</h1><table><tr><th>billing sign-in required</th></tr></table></html>")
      if (url === "https://ci.smithers.sh/api/status") {
        return mockResp(200, JSON.stringify({ overall: "passing", at: 1_797_573_000_000, checks: [{ name: "a", ok: 1, ms: 10 }] }))
      }
      if (url === "https://ci.smithers.sh/docs/cloud") return mockResp(200, "<title>Smithers CI · Smithers Cloud</title>Smithers Cloud Shared remote cache Join the private waitlist <a href=\"/invite\">Request an invite</a>")
      if (url === "https://ci.smithers.sh/contact") return mockResp(200, "Work with us /api/inquiries")
      if (url === "https://ci.smithers.sh/invite") return mockResp(200, "Smithers Cloud invite /api/invitations Join the private waitlist https://smithers.sh/privacy/")
      if (url === "https://ci.smithers.sh/api/inquiries" || url === "https://ci.smithers.sh/api/invitations") {
        return mockResp(400, JSON.stringify({ received: false }))
      }
      if (url === "https://smithers.sh/api/health" || url === "https://bugs.smithers.sh/healthz") {
        return mockResp(200, JSON.stringify({ ok: true }))
      }
      if (url === "https://build.smithers.sh/healthz") {
        return mockResp(200, JSON.stringify({ ok: true }), { "smithers-cache-contract": "result-only-v1" })
      }
      if (url.startsWith("https://registry.npmjs.org/")) {
        if (url.endsWith(".tgz")) return mockResp(200, "")
        const name = url.includes("%2fcli") || url.includes("%2Fcli")
          ? "@smthrs/cli"
          : url.includes("build-cli")
            ? "@smthrs/build-cli"
            : url.includes("/smthrs/")
              ? "smthrs"
              : "smithers-ci"
        const binKey = name === "@smthrs/build-cli" ? "smithers-build" : name === "smithers-ci" ? "smithers-ci" : "smthrs"
        return mockResp(200, JSON.stringify({
          name,
          version: "1.0.0-rc.25",
          bin: { [binKey]: "bin.mjs" },
          dependencies: { "@smthrs/cli": "1.0.0-rc.25" },
          dist: { tarball: "https://registry.npmjs.org/pkg/-/pkg-1.0.0-rc.25.tgz" },
        }))
      }
      if (url === "https://github.com/smithersai/smithers") return mockResp(200, "smithersai/smithers")
      if (url === "https://api.github.com/repos/smithersai/smithers") {
        return mockResp(200, JSON.stringify({ full_name: "smithersai/smithers", default_branch: "main" }))
      }
      if (url === "https://api.github.com/repos/smithersai/smithers/releases/latest") {
        return mockResp(200, JSON.stringify({ tag_name: "v1.0.0", html_url: "https://github.com/smithersai/smithers/releases/tag/v1.0.0", draft: false }))
      }
      if (url === "https://smithers.sh/docs") {
        return mockResp(307, "", { location: "https://smithers.sh/docs/" })
      }
      if (url === "https://smithers.sh/migration/1.0") return mockResp(307, "", { location: "https://smithers.sh/migration/1.0/" })
      if (url === "https://smithers.sh/docs/how-it-works/threads") return mockResp(301, "", { location: "https://smithers.sh/docs/installation/" })
      if (url === "https://smithers.sh/docs/reference/subpackages") return mockResp(301, "", { location: "https://smithers.sh/docs/reference/api/" })
      if (url === "https://ci.smithers.sh/benchmarks") return mockResp(302, "", { location: "https://ci.smithers.sh/docs/about/benchmarks" })
      if (url === "https://flows.smithers.sh/") {
        return mockResp(200, '<title>Smithers Flows</title><main id="canvas"></main><script src="./studio.mjs"></script>')
      }
      if (url === "https://flows.smithers.sh/docs/") return mockResp(301, "", { location: "https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/docs" })
      if (url.startsWith("https://agent.smithers.sh/")) return mockResp(301, "", { location: "https://github.com/smithersai/smithers/tree/main/packages/smithers/agent/docs" })
      if (url.startsWith("https://cli.smithers.sh/")) return mockResp(301, "", { location: "https://github.com/smithersai/smithers/tree/main/packages/smithers/docs" })
      if (url.startsWith("https://core.smithers.sh/")) return mockResp(301, "", { location: "https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/core/docs" })
      const probe = DEFAULT_CANARY_PROBES.find((p) => p.url === url); const titleMarker = probe?.mustContain?.[0]?.replace(/^<title>/, "") ?? "Smithers"; const markers = (probe?.mustContain ?? []).join(" "); return mockResp(200, "<html><title>" + titleMarker + " | Smithers</title><body>" + markers + "</body></html>")
    }

    const coreEnv = {
      CANARY_HISTORY: kv,
      CANARY_WEBHOOK_URL: "https://hooks.example.test/canary",
      CANARY_FAIL_THRESHOLD: "2",
      CANARY_RECOVER_THRESHOLD: "1",
      CANARY_ADMIN_TOKEN: "secret-admin-token",
    }
    const core = new CanaryMonitorCore(makeSqliteAdapter(db), coreEnv, {
      fetch: mockFetch,
      performanceNow: () => 50,
    })

    const workerEnv: CanaryWorkerEnv = {
      ...coreEnv,
      CANARY_MONITOR: { getByName: () => core },
    }

    // Healthz
    const healthRes = await handleCanaryFetch(new Request("https://canary.test/healthz"), workerEnv)
    expect(healthRes.status).toBe(503)
    expect(await healthRes.json()).toMatchObject({ ok: false, schedule: "*/5 * * * *" })

    // Admin run rejected without bearer token
    const unauthRun = await handleCanaryFetch(new Request("https://canary.test/run", { method: "POST" }), workerEnv)
    expect(unauthRun.status).toBe(401)

    // Scheduled tick 1: suspect only, no alert
    const tick1 = await handleCanaryScheduled({ scheduledTime: 1_797_573_000_000 }, workerEnv)
    expect(tick1.duplicate).toBe(false)
    expect(alertsSent).toHaveLength(0)

    // Scheduled tick 2: reaches threshold 2 -> fires alert once
    const tick2 = await handleCanaryScheduled({ scheduledTime: 1_797_573_300_000 }, workerEnv)
    expect(tick2.transitionCount).toBe(1)
    expect(alertsSent).toHaveLength(1)

    // Status & history HTTP endpoints return persisted state
    const statusRes = await handleCanaryFetch(new Request("https://canary.test/status"), workerEnv)
    expect(statusRes.status).toBe(200)
    const statusJson = (await statusRes.json()) as { overall: string }
    expect(statusJson.overall).toBe("unknown")

    const historyRes = await handleCanaryFetch(new Request("https://canary.test/history"), workerEnv)
    const historyJson = (await historyRes.json()) as { runs: Array<unknown>; alerts: Array<unknown> }
    expect(historyJson).toMatchObject({ pendingAlertCount: 0, configuredChannelCount: 1 })
    expect(historyJson.runs).toHaveLength(2)
    expect(historyJson.alerts).toHaveLength(1)
    expect(kvData.has("latest")).toBe(true)

    // Recover and trigger via authenticated POST /run
    cloudHealthy = true
    const authRun = await handleCanaryFetch(
      new Request("https://canary.test/run", {
        method: "POST",
        headers: { authorization: "Bearer secret-admin-token" },
      }),
      workerEnv,
    )
    expect(authRun.status).toBe(200)
    expect(alertsSent).toHaveLength(2)
  })

  it("declares Alchemy stack with */5 * * * * cron, Durable Object, KV, and redacted secrets", async () => {
    expect(CANARY_CRON_SCHEDULE).toBe("*/5 * * * *")
    const props = canaryWorkerProps({
      workerName: "smithers-canary",
      historyNamespaceTitle: "smithers-canary-history",
      failThreshold: "2",
      recoverThreshold: "1",
      repeatAlertAfterMs: "21600000",
      webhookUrl: Option.some("redacted-webhook"),
      webhookSecret: Option.none(),
      slackWebhookUrl: Option.none(),
      telegramBotToken: Option.some("redacted-tg"),
      telegramChatId: Option.some("redacted-chat"),
      adminToken: Option.none(),
      readToken: Option.none(),
      githubToken: Option.none(),
    })

    expect(props.crons).toEqual(["*/5 * * * *"])
    expect(props.main).toBe("worker/CanaryWorker.ts")
    expect(props.env.CANARY_MONITOR).toBeDefined()
    expect(props.env.CANARY_HISTORY).toBeDefined()
    expect(props.env.CANARY_WEBHOOK_URL).toBe("redacted-webhook")
    expect(props.env.CANARY_TELEGRAM_BOT_TOKEN).toBe("redacted-tg")

    // Verify workerd bundle compiles cleanly via esbuild
    const bundled = await build({
      entryPoints: [resolve(import.meta.dirname, "../worker/CanaryWorker.ts")],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      target: "es2022",
      conditions: ["workerd", "worker", "browser"],
      external: ["node:*", "cloudflare:*"],
    })
    expect(bundled.outputFiles[0]?.text.length ?? 0).toBeGreaterThan(1000)
  })

  it("keeps GitHub Actions canary.yml and Smithers workflow aligned on */5 * * * *", () => {
    const root = resolve(import.meta.dirname, "../../..")
    const yml = parseYaml(readFileSync(resolve(root, ".github/workflows/canary.yml"), "utf8")) as {
      on: { schedule: Array<{ cron: string }>; workflow_dispatch?: unknown }
      permissions: Record<string, string>
      jobs: Record<string, { steps: Array<{ uses?: string; with?: Record<string, unknown>; run?: string }> }>
    }

    expect(yml.on.schedule).toEqual([{ cron: "*/5 * * * *" }])
    expect(yml.on.workflow_dispatch).toBeDefined()
    expect(yml.permissions).toEqual({ contents: "read", actions: "read" })

    const canaryJob = yml.jobs["canary"]
    expect(canaryJob).toBeDefined()
    const checkout = canaryJob?.steps.find((s) => s.uses?.startsWith("actions/checkout@"))
    expect(checkout?.with?.["persist-credentials"]).toBe(false)
    const runStep = canaryJob?.steps.find((s) => s.run?.includes("apps/sh/src/canary/cli.ts"))
    expect(runStep).toBeDefined()

    expect(runStep?.run).toContain("--state-file canary-state/state.sqlite --notify")
  })
})
