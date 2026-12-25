import { describe, expect, it } from "vitest"
import { DEFAULT_CANARY_PROBES } from "../src/canary/probes.ts"
import { checkTlsCertificate, runCli } from "../src/canary/cli.ts"
import { detectProxyErrorPage, formatCanaryMarkdown, formatCanaryText, runCanarySuite } from "../src/canary/runner.ts"
import type { CanaryFetch, CanaryResponseLike, ProbeDefinition } from "../src/canary/types.ts"

const makeResponse = (
  status: number,
  body: string,
  headersMap: Readonly<Record<string, string>> = {},
): CanaryResponseLike => {
  const headers = new Headers(headersMap)
  return {
    status,
    headers: { get: (name: string) => headers.get(name) },
    text: async () => body,
    json: async () => JSON.parse(body),
    body: { cancel: async () => {} },
  }
}

const makeHealthyFetch = (nowMs: number): CanaryFetch => {
  return async (url: string, init) => {
    const parsed = new URL(url)
    const host = parsed.hostname
    const path = parsed.pathname

    if (init?.method === "HEAD" && host === "registry.npmjs.org") {
      return makeResponse(200, "")
    }

    if (host === "ci.smithers.sh") {
      if (path === "/") {
        return makeResponse(200, "<html><head><title>Smithers CI · Fail fast</title></head><body><main>Smithers CI npx smithers-ci@1.0.0-rc.25 --commits 10</main></body></html>")
      }
      if (path === "/pricing") {
        return makeResponse(200, "<html><head><title>Smithers CI · Local and Cloud access</title></head><body>Local and self-hosted Smithers CI are free. Cloud is an invite-only private alpha. <a href=\"/invite\">Request an invite</a> to join the private waitlist. Joining the waitlist does not grant access.</body></html>")
      }
      if (path === "/ci") {
        return makeResponse(200, "<html><head><title>Smithers CI</title></head><body>Smithers CI <a href=\"https://smithers.sh/ci\">Runs</a> <a href=\"/docs/getting-started/quickstart\">Start</a></body></html>")
      }
      if (path === "/status") {
        return makeResponse(200, "<html><head><title>Smithers CI and Cloud status</title></head><body><h1>Smithers CI and Cloud status</h1><table><tr><th>billing sign-in required</th></tr></table></body></html>")
      }
      if (path === "/api/status") {
        return makeResponse(200, JSON.stringify({ overall: "passing", at: nowMs - 30_000, checks: [{ name: "homepage", ok: 1, ms: 42 }] }), { "content-type": "application/json" })
      }
      if (path === "/docs/cloud") {
        return makeResponse(200, "<html><head><title>Smithers CI · Smithers Cloud</title></head><body>Smithers Cloud Shared remote cache Join the private waitlist <a href=\"/invite\">Request an invite</a></body></html>")
      }
      if (path === "/contact") {
        return makeResponse(200, "<html><body>Work with us /api/inquiries</body></html>")
      }
      if (path === "/invite") {
        return makeResponse(200, "<html><body>Smithers Cloud invite /api/invitations Join the private waitlist https://smithers.sh/privacy/</body></html>")
      }
      if (path === "/benchmarks") {
        return makeResponse(302, "", { location: "https://ci.smithers.sh/docs/about/benchmarks" })
      }
      if (path === "/prompt.md") {
        return makeResponse(200, "# Smithers CI\n## Complete Documentation")
      }
      if (path === "/api/inquiries" || path === "/api/invitations") {
        return makeResponse(400, JSON.stringify({ received: false }), { "content-type": "application/json" })
      }
      if (path === "/docs") {
        return makeResponse(200, "<html><title>Smithers CI</title><body>Smithers CI</body></html>")
      }
      if (path === "/docs/getting-started/quickstart") {
        return makeResponse(200, "<html><body>smithers-ci@1.0.0-rc.25</body></html>")
      }
      if (path === "/docs/getting-started/affected") return makeResponse(200, "<html><body>Run affected checks</body></html>")
      if (path === "/docs/getting-started/agents") return makeResponse(200, "<html><body>Connect your coding agent</body></html>")
      if (path === "/docs/ci-as-code") return makeResponse(200, "<html><body>Configure your CI as code</body></html>")
      if (path === "/docs/predictive-ci") return makeResponse(200, "<html><body>Predictive CI</body></html>")
      if (path === "/docs/about/benchmarks") return makeResponse(200, "<html><body>Benchmarks</body></html>")
      if (path === "/docs/reference/cli") return makeResponse(200, "<html><body>Command reference</body></html>")
    }

    if (host === "smithers.sh") {
      if (path === "/") {
        return makeResponse(200, "<html><head><title>Smithers · Optimizing agentic workflows</title></head><body><main>Smithers CI</main></body></html>")
      }
      if (path === "/pricing") {
        return makeResponse(200, "<html><head><title>Smithers Cloud waitlist</title></head><body>Join the waitlist https://ci.smithers.sh/invite</body></html>")
      }
      if (path === "/ci") {
        return makeResponse(200, '<html><head><title>Smithers</title></head><body><div id="root"></div></body></html>')
      }
      if (path === "/api/health") {
        return makeResponse(200, JSON.stringify({ ok: true, service: "smithers-sh" }))
      }
      if (path === "/docs") {
        return makeResponse(307, "", { location: "https://smithers.sh/docs/" })
      }
      if (path === "/migration/1.0") {
        return makeResponse(307, "", { location: "https://smithers.sh/migration/1.0/" })
      }
      if (path === "/docs/how-it-works/threads") {
        return makeResponse(301, "", { location: "https://smithers.sh/docs/installation/" })
      }
      if (path === "/docs/reference/subpackages") {
        return makeResponse(301, "", { location: "https://smithers.sh/docs/reference/api/" })
      }
      if (path === "/llms.txt") {
        return makeResponse(200, "# Smithers\nhttps://smithers.sh/docs/")
      }
      const docsMatch = DEFAULT_CANARY_PROBES.find((p) => p.url === url && p.kind === "html")
      if (docsMatch?.mustContain?.[0]) {
        const marker = docsMatch.mustContain[0].replace(/^<title>/, "")
        return makeResponse(200, `<html><head><title>${marker} | Smithers</title></head><body>${marker}</body></html>`)
      }
    }

    if (url === "https://flows.smithers.sh/") {
      return makeResponse(200, '<title>Smithers Flows</title><main id="canvas"></main><script src="./studio.mjs"></script>')
    }
    if (url === "https://flows.smithers.sh/docs/") return makeResponse(301, "", { location: "https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/docs" })
    if (host === "agent.smithers.sh") return makeResponse(301, "", { location: "https://github.com/smithersai/smithers/tree/main/packages/smithers/agent/docs" })
    if (host === "cli.smithers.sh") return makeResponse(301, "", { location: "https://github.com/smithersai/smithers/tree/main/packages/smithers/docs" })
    if (host === "core.smithers.sh") return makeResponse(301, "", { location: "https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/core/docs" })

    if (host === "github.com" && path === "/smithersai/smithers") {
      return makeResponse(200, "<html><body>smithersai/smithers</body></html>")
    }
    if (host === "api.github.com" && path === "/repos/smithersai/smithers") {
      return makeResponse(200, JSON.stringify({ full_name: "smithersai/smithers", default_branch: "main" }))
    }
    if (host === "api.github.com" && path === "/repos/smithersai/smithers/releases/latest") {
      return makeResponse(200, JSON.stringify({ tag_name: "v1.0.0", html_url: "https://github.com/smithersai/smithers/releases/tag/v1.0.0", draft: false }))
    }

    if (host === "registry.npmjs.org") {
      const pkgSpecs: Readonly<Record<string, { name: string; version: string; bin: Record<string, string>; deps?: Record<string, string> }>> = {
        "/smithers-ci/latest": { name: "smithers-ci", version: "1.0.0-rc.25", bin: { "smithers-ci": "bin/smithers-ci.mjs" }, deps: { "@smthrs/cli": "1.0.0-rc.25" } },
        "/smithers-ci/next": { name: "smithers-ci", version: "1.0.0-rc.25", bin: { "smithers-ci": "bin/smithers-ci.mjs" }, deps: { "@smthrs/cli": "1.0.0-rc.25" } },
        "/smithers-ci/1.0.0-rc.25": { name: "smithers-ci", version: "1.0.0-rc.25", bin: { "smithers-ci": "bin/smithers-ci.mjs" }, deps: { "@smthrs/cli": "1.0.0-rc.25" } },
        "/@smthrs%2fcli/latest": { name: "@smthrs/cli", version: "1.0.0-rc.25", bin: { smthrs: "./bin/smithers.mjs" } },
        "/@smthrs%2fcli/next": { name: "@smthrs/cli", version: "1.0.0-rc.25", bin: { smthrs: "./bin/smithers.mjs" } },
        "/@smthrs%2fbuild-cli/latest": { name: "@smthrs/build-cli", version: "1.0.0-rc.25", bin: { "smithers-build": "./src/main.js" } },
        "/@smthrs%2fbuild-cli/next": { name: "@smthrs/build-cli", version: "1.0.0-rc.25", bin: { "smithers-build": "./src/main.js" } },
        "/smthrs/next": { name: "smthrs", version: "1.0.0-rc.25", bin: { smthrs: "./bin/smthrs.mjs" }, deps: { "@smthrs/cli": "1.0.0-rc.25" } },
      }
      const spec = pkgSpecs[path.replace("%2F", "%2f")]
      if (spec) {
        return makeResponse(200, JSON.stringify({
          name: spec.name,
          version: spec.version,
          bin: spec.bin,
          dependencies: spec.deps ?? {},
          dist: { tarball: `https://registry.npmjs.org/${spec.name}/-/${spec.name.split("/").pop()}-${spec.version}.tgz` },
        }))
      }
    }

    if (host === "api.smithers.sh" && path === "/api/health") {
      return makeResponse(200, JSON.stringify({ ok: true }))
    }
    if (host === "build.smithers.sh" && path === "/healthz") {
      return makeResponse(200, JSON.stringify({ ok: true }), { "smithers-cache-contract": "result-only-v1" })
    }
    if (host === "bugs.smithers.sh" && path === "/healthz") {
      return makeResponse(200, JSON.stringify({ ok: true }))
    }

    return makeResponse(404, `Unhandled mock route: ${url}`)
  }
}

describe("CanaryRunner", () => {
  it.each(["pricing:ci", "pricing:sh", "pricing:ci-cloud-docs", "ci:invite"])(
    "rejects sales on %s even when the waitlist link is still present",
    async (id) => {
      const page = DEFAULT_CANARY_PROBES.find((probe) => probe.id === id)!
      const body = await (await makeHealthyFetch(0)(page.url)).text()
      for (const offer of [
        "$0.006/min", "$50 monthly", "USD 25", "&#36;15", "$<!-- -->50", "<span>$</span>50",
        "$&nbsp;50", "50 USD", "€50", "£50", "&#x24;5", "&dollar;5", "credit packs", "{{price}}",
        "checkout.stripe.com", "buy.stripe.com", "Start your free trial", "Trial without a charge",
        "Get instant access", "Requests are automatically approved",
      ]) {
        const report = await runCanarySuite({ probeIds: [id], fetch: async () => makeResponse(200, body + offer) })
        expect(report.probes[0]?.failureKind, offer).toBe("content_mismatch")
      }
    },
  )

  it("requires free local use and a working waitlist path without promising automatic admission", async () => {
    const body = await (await makeHealthyFetch(0)("https://ci.smithers.sh/pricing")).text()
    const check = async (html: string) => (await runCanarySuite({
      probeIds: ["pricing:ci"],
      fetch: async () => makeResponse(200, html),
    })).probes[0]
    expect((await check(body + 'Use $smithers-ci <img src="data:image/png;base64,XYZ4usD+4jm">'))?.ok).toBe(true)
    for (const marker of ["are free", "invite-only private alpha", 'href="/invite"', "private waitlist", "does not grant access"]) {
      expect((await check(body.replace(marker, "")))?.failureKind, marker).toBe("content_mismatch")
    }
  })

  it("passes the entire canonical probe catalog when all endpoints are healthy", async () => {
    const nowMs = Date.parse("2026-12-18T06:00:00Z")
    const report = await runCanarySuite({
      now: () => nowMs,
      performanceNow: () => 10,
      fetch: makeHealthyFetch(nowMs),
      tlsCheck: async () => ({ ok: true, daysRemaining: 60, protocol: "TLSv1.3" }),
      vantage: "test-suite",
    })

    expect(report.overall).toBe("green")
    expect(report.counts.failed).toBe(0)
    expect(report.counts.total).toBe(DEFAULT_CANARY_PROBES.length)
    expect(report.counts.passed).toBe(DEFAULT_CANARY_PROBES.length)

    const text = formatCanaryText(report)
    expect(text).toContain("GREEN")
    expect(text).toContain("homepage:ci")

    const md = formatCanaryMarkdown(report)
    expect(md).toContain("PASSING")
    expect(md).toContain("https://smithers.sh/pricing")
  })

  it("rejects a Hub or cache response served at the Cloud API address", async () => {
    for (const response of [
      makeResponse(200, JSON.stringify({ ok: true, service: "smithers-sh" })),
      makeResponse(200, JSON.stringify({ ok: true }), { "smithers-cache-contract": "result-only-v1" }),
    ]) {
      const report = await runCanarySuite({
        probeIds: ["api:cloud-api-health"],
        fetch: async () => response,
      })
      expect(report.overall).toBe("red")
      expect(report.probes[0]?.error).toContain("Cloud API")
    }
  })

  it("fails on HTTP 500, HTTP 502 origin error, and Cloudflare Error 1016 interstitial", async () => {
    const baseFetch = makeHealthyFetch(Date.now())
    const report = await runCanarySuite({
      probeIds: ["homepage:ci", "api:cloud-api-health", "homepage:sh"],
      fetch: async (url, init) => {
        if (url === "https://ci.smithers.sh/") {
          return makeResponse(500, "Internal Server Error")
        }
        if (url === "https://api.smithers.sh/api/health") {
          return makeResponse(502, "<html><title>502 Server Error</title><body>Error</body></html>")
        }
        if (url === "https://smithers.sh/") {
          return makeResponse(530, "<html><div class=\"cf-error-details\">Error 1016 Origin DNS error</div></html>")
        }
        return baseFetch(url, init)
      },
    })

    expect(report.overall).toBe("red")
    expect(report.counts.failed).toBe(3)
    const ci = report.probes.find((p) => p.id === "homepage:ci")
    const api = report.probes.find((p) => p.id === "api:cloud-api-health")
    const sh = report.probes.find((p) => p.id === "homepage:sh")

    expect(ci?.failureKind).toBe("http_status")
    expect(ci?.status).toBe(500)
    expect(api?.failureKind).toBe("cloudflare_error")
    expect(api?.error).toContain("502")
    expect(sh?.failureKind).toBe("cloudflare_error")
    expect(sh?.error).toContain("cf-error-details")
  })

  it("detects Cloudflare challenges and proxy titles", () => {
    const headers = { get: (k: string) => (k === "cf-mitigated" ? "challenge" : null) }
    expect(detectProxyErrorPage(403, headers, "")).toContain("cf-mitigated")
    expect(detectProxyErrorPage(200, { get: () => null }, "<title>Just a moment...</title>")).toMatch(/just a moment/i)
  })

  it("handles request timeouts cleanly without crashing", async () => {
    const report = await runCanarySuite({
      probeIds: ["api:smithers-sh-health"],
      fetch: async () => {
        const err = new Error("The operation was aborted due to timeout")
        err.name = "TimeoutError"
        throw err
      },
    })

    expect(report.overall).toBe("red")
    const probe = report.probes[0]
    expect(probe?.ok).toBe(false)
    expect(probe?.timedOut).toBe(true)
    expect(probe?.failureKind).toBe("timeout")
  })

  it("fails content mismatches, empty bodies, and leaked template placeholders", async () => {
    const probeList: ReadonlyArray<ProbeDefinition> = [
      {
        id: "test:empty",
        name: "Empty",
        group: "homepage",
        url: "https://example.test/empty",
        kind: "html",
        expectedStatus: 200,
        slaMs: 1000,
        timeoutMs: 2000,
      },
      {
        id: "test:missing-marker",
        name: "Missing marker",
        group: "homepage",
        url: "https://example.test/missing",
        kind: "html",
        expectedStatus: 200,
        slaMs: 1000,
        timeoutMs: 2000,
        mustContain: ["Smithers Pricing"],
      },
      {
        id: "test:template-leak",
        name: "Template leak",
        group: "pricing-ci",
        url: "https://example.test/pricing",
        kind: "html",
        expectedStatus: 200,
        slaMs: 1000,
        timeoutMs: 2000,
        mustContain: ["Pricing"],
        mustNotContain: ["{{"],
      },
    ]

    const report = await runCanarySuite({
      probes: probeList,
      fetch: async (url) => {
        if (url.endsWith("/empty")) return makeResponse(200, "   ")
        if (url.endsWith("/missing")) return makeResponse(200, "<html><body>Hello world</body></html>")
        return makeResponse(200, "<html><body>Pricing {{minute}}</body></html>")
      },
    })

    expect(report.overall).toBe("red")
    expect(report.probes[0]?.failureKind).toBe("empty_body")
    expect(report.probes[1]?.failureKind).toBe("content_mismatch")
    expect(report.probes[2]?.failureKind).toBe("content_mismatch")
    expect(report.probes[2]?.error).toContain("forbidden marker")
  })

  it("flags latency SLA breaches even when HTTP 200 and content are valid", async () => {
    let clock = 0
    const report = await runCanarySuite({
      probeIds: ["homepage:ci"],
      performanceNow: () => clock,
      slaOverrideMs: 500,
      fetch: async () => {
        clock += 750
        return makeResponse(200, "<html><title>Smithers CI</title><main>Smithers CI</main></html>")
      },
    })

    expect(report.overall).toBe("red")
    expect(report.counts.slaBreached).toBe(1)
    expect(report.probes[0]?.ok).toBe(false)
    expect(report.probes[0]?.slaBreached).toBe(true)
    expect(report.probes[0]?.failureKind).toBe("latency_sla")
    expect(report.probes[0]?.durationMs).toBe(750)
  })

  it("checks the Flows editor and its docs redirect independently", async () => {
    const probes = DEFAULT_CANARY_PROBES.filter((probe) => probe.id === "homepage:flows" || probe.id === "docs-redirect:flows")
    const healthy = makeHealthyFetch(Date.now())
    expect(probes).toHaveLength(2)
    for (const broken of probes) {
      const report = await runCanarySuite({
        probes,
        fetch: async (url, init) => url === broken.url
          ? makeResponse(200, "<title>Smithers Flows</title>")
          : healthy(url, init),
      })
      expect(report.probes.filter((probe) => !probe.ok).map((probe) => probe.id)).toEqual([broken.id])
    }
  })

  it("validates redirect targets, protocol upgrades, loops, and unexpected 3xx on 200 endpoints", async () => {
    const probes: ReadonlyArray<ProbeDefinition> = [
      {
        id: "redir:loop",
        name: "Loop",
        group: "docs",
        url: "https://smithers.sh/docs",
        kind: "redirect",
        expectedStatus: 307,
        expectedRedirectLocation: /\/docs\/$/,
        verifyRedirectTarget: true,
        slaMs: 1000,
        timeoutMs: 2000,
      },
      {
        id: "redir:downgrade",
        name: "Downgrade",
        group: "docs",
        url: "https://flows.smithers.sh/",
        kind: "redirect",
        expectedStatus: 301,
        expectedRedirectLocation: /github\.com/,
        slaMs: 1000,
        timeoutMs: 2000,
      },
      {
        id: "html:unexpected-302",
        name: "Unexpected redirect",
        group: "homepage",
        url: "https://ci.smithers.sh/",
        kind: "html",
        expectedStatus: 200,
        slaMs: 1000,
        timeoutMs: 2000,
      },
    ]

    const report = await runCanarySuite({
      probes,
      fetch: async (url) => {
        if (url === "https://smithers.sh/docs") return makeResponse(307, "", { location: "https://smithers.sh/docs/" })
        if (url === "https://smithers.sh/docs/") return makeResponse(307, "", { location: "https://smithers.sh/docs" })
        if (url === "https://flows.smithers.sh/") return makeResponse(301, "", { location: "http://github.com/smithersai/smithers" })
        return makeResponse(302, "", { location: "https://ci.smithers.sh/login" })
      },
    })

    expect(report.overall).toBe("red")
    expect(report.probes[0]?.failureKind).toBe("redirect_invalid")
    expect(report.probes[0]?.error).toContain("loop")
    expect(report.probes[1]?.failureKind).toBe("redirect_invalid")
    expect(report.probes[1]?.error).toContain("downgraded")
    expect(report.probes[2]?.failureKind).toBe("redirect_invalid")
    expect(report.probes[2]?.error).toContain("Unexpected redirect")
  })

  it("catches npm missing bin, zero version, version pin mismatch, and missing tarball", async () => {
    const baseFetch = makeHealthyFetch(Date.now())
    const report = await runCanarySuite({
      groups: ["npm"],
      fetch: async (url, init) => {
        if (url === "https://registry.npmjs.org/smithers-ci/latest") {
          return makeResponse(200, JSON.stringify({
            name: "smithers-ci",
            version: "0.0.0",
            dist: { tarball: "https://registry.npmjs.org/smithers-ci/-/smithers-ci-0.0.0.tgz" },
          }))
        }
        if (url === "https://registry.npmjs.org/smthrs/next") {
          return makeResponse(200, JSON.stringify({
            name: "smthrs",
            version: "1.0.0-rc.24",
            bin: { smthrs: "./bin/smthrs.mjs" },
            dependencies: { "@smthrs/cli": "1.0.0-rc.24" },
            dist: { tarball: "https://registry.npmjs.org/smthrs/-/smthrs-1.0.0-rc.24.tgz" },
          }))
        }
        if (init?.method === "HEAD" && url.includes("build-cli-1.0.0-rc.25.tgz")) {
          return makeResponse(404, "")
        }
        return baseFetch(url, init)
      },
    })

    expect(report.overall).toBe("red")
    expect(report.probes.find((p) => p.id === "npm:smithers-ci-latest")?.failureKind).toBe("npm_contract")
    expect(report.probes.find((p) => p.id === "npm:smthrs-next")?.failureKind).toBe("npm_contract")
    expect(report.probes.find((p) => p.id === "npm:smthrs-build-cli-latest")?.failureKind).toBe("npm_contract")
    expect(report.probes.find((p) => p.id === "npm:smthrs-cli-next")?.ok).toBe(true)
    expect(report.probes.find((p) => p.id === "npm:homepage-pinned-cli")?.ok).toBe(true)
  })

  it("enforces TLS certificate days-remaining thresholds", async () => {
    const report = await runCanarySuite({
      groups: ["tls"],
      tlsCheck: async (host) =>
        host === "api.smithers.sh"
          ? { ok: true, daysRemaining: 5, validTo: "2026-12-23T00:00:00Z", protocol: "TLSv1.3" }
          : { ok: true, daysRemaining: 45, validTo: "2027-02-01T00:00:00Z", protocol: "TLSv1.3" },
    })

    expect(report.overall).toBe("red")
    const failing = report.probes.find((p) => p.id === "tls:api.smithers.sh")
    expect(failing?.ok).toBe(false)
    expect(failing?.failureKind).toBe("tls_error")
    expect(failing?.error).toContain("5 days")
  })

  it("prints CLI help cleanly and exits 0 without hitting network", async () => {
    const logged: Array<string> = []
    const origLog = console.log
    console.log = (...args: ReadonlyArray<unknown>) => {
      logged.push(args.map(String).join(" "))
    }
    try {
      const code = await runCli(["--help"])
      expect(code).toBe(0)
      expect(logged.join("\n")).toContain("--advisory-exit-zero")
      expect(logged.join("\n")).toContain("--json")
    } finally {
      console.log = origLog
    }
  })
})

it("stops a cancelled TLS probe without opening a connection", async () => {
  const result = await checkTlsCertificate("example.invalid", 1000, AbortSignal.abort())
  expect(result).toEqual({ ok: false, daysRemaining: null, error: "TLS check cancelled" })
})
