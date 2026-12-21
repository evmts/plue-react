import type { ProbeDefinition } from "./types.ts"

const DEFAULT_HTML_SLA_MS = 3_000
const DEFAULT_HTML_TIMEOUT_MS = 8_000
const DEFAULT_API_SLA_MS = 3_000
const DEFAULT_API_TIMEOUT_MS = 8_000
const DEFAULT_EXTERNAL_SLA_MS = 5_000
const DEFAULT_EXTERNAL_TIMEOUT_MS = 10_000

const STATUS_FRESHNESS_MAX_AGE_MS = 5 * 60_000

interface HtmlRouteSpec {
  readonly id: string
  readonly name: string
  readonly group: ProbeDefinition["group"]
  readonly url: string
  readonly mustContain: ReadonlyArray<string>
  readonly mustNotContain?: ReadonlyArray<string> | undefined
  readonly slaMs?: number | undefined
  readonly diagnosticHint?: string | undefined
}

interface RedirectRouteSpec {
  readonly id: string
  readonly name: string
  readonly group: ProbeDefinition["group"]
  readonly url: string
  readonly expectedStatus: number | ReadonlyArray<number>
  readonly expectedRedirectLocation: string | RegExp
  readonly verifyRedirectTarget?: boolean | undefined
  readonly diagnosticHint?: string | undefined
}

const makeHtmlProbe = (spec: HtmlRouteSpec): ProbeDefinition => ({
  id: spec.id,
  name: spec.name,
  group: spec.group,
  url: spec.url,
  method: "GET",
  kind: "html",
  expectedStatus: 200,
  slaMs: spec.slaMs ?? DEFAULT_HTML_SLA_MS,
  timeoutMs: DEFAULT_HTML_TIMEOUT_MS,
  critical: true,
  requireNonEmpty: true,
  mustContain: spec.mustContain,
  ...(spec.mustNotContain !== undefined ? { mustNotContain: spec.mustNotContain } : {}),
  ...(spec.diagnosticHint !== undefined ? { diagnosticHint: spec.diagnosticHint } : {}),
})

const makeRedirectProbe = (spec: RedirectRouteSpec): ProbeDefinition => ({
  id: spec.id,
  name: spec.name,
  group: spec.group,
  url: spec.url,
  method: "GET",
  kind: "redirect",
  expectedStatus: spec.expectedStatus,
  slaMs: DEFAULT_HTML_SLA_MS,
  timeoutMs: DEFAULT_HTML_TIMEOUT_MS,
  critical: true,
  requireNonEmpty: false,
  expectedRedirectLocation: spec.expectedRedirectLocation,
  verifyRedirectTarget: spec.verifyRedirectTarget ?? false,
  ...(spec.diagnosticHint !== undefined ? { diagnosticHint: spec.diagnosticHint } : {}),
})

const HOMEPAGE_PROBES: ReadonlyArray<ProbeDefinition> = [
  makeHtmlProbe({
    id: "homepage:ci",
    name: "Homepage ci.smithers.sh",
    group: "homepage",
    url: "https://ci.smithers.sh/",
    mustContain: ["<title>Smithers CI", "Smithers CI", "<main"],
    mustNotContain: ["{{"],
  }),
  makeHtmlProbe({
    id: "homepage:flows",
    name: "Flows Studio",
    group: "homepage",
    url: "https://flows.smithers.sh/",
    mustContain: ["<title>Smithers Flows", 'id="canvas"', "studio.mjs"],
  }),
  makeHtmlProbe({
    id: "homepage:sh",
    name: "Homepage smithers.sh",
    group: "homepage",
    url: "https://smithers.sh/",
    mustContain: ["<title>Smithers", "Smithers CI", "<main"],
    mustNotContain: ["{{"],
  }),
]

// Check the offer as well as the link. Dollar-prefixed commands and shell
// variables are valid in the Cloud guide, so require a number after currency.
const makeWaitlistProbe = (spec: HtmlRouteSpec): ProbeDefinition => ({
  ...makeHtmlProbe(spec),
  mustNotContain: [...(spec.mustNotContain ?? []), "{{", "credit packs", "checkout.stripe.com", "buy.stripe.com"],
  mustMatch: [
    /^(?![\s\S]*(?:[$€£]|&#0*36;|&#x0*24;|&dollar;|\bUSD)(?:\s|&nbsp;|<[^<>]*>)*\d)/i,
    /^(?![\s\S]*\b\d+(?:[.,]\d+)?\s*USD\b)/i,
    /^(?![\s\S]*\b(?:start (?:your |a )?free trial|trial without a charge|get instant access|requests are automatically approved)\b)/i,
  ],
})

const PRICING_CI_PROBES: ReadonlyArray<ProbeDefinition> = [
  makeWaitlistProbe({
    id: "pricing:ci",
    name: "Local CI and Cloud waitlist (ci.smithers.sh/pricing)",
    group: "pricing-ci",
    url: "https://ci.smithers.sh/pricing",
    mustContain: [
      "Local and self-hosted Smithers CI are free",
      "invite-only private alpha",
      'href="/invite"',
      "private waitlist",
      "Joining the waitlist does not grant access",
    ],
    diagnosticHint: "Check free local access, the invitation link and the private waitlist notice.",
  }),
  makeHtmlProbe({
    id: "ci:ci",
    name: "CI page (ci.smithers.sh/ci)",
    group: "pricing-ci",
    url: "https://ci.smithers.sh/ci",
    mustContain: ["Smithers CI", 'href="https://smithers.sh/ci"', 'href="/docs/getting-started/quickstart"'],
    diagnosticHint: "Check the CI site links to the workspace viewer and the local quickstart.",
  }),
  makeHtmlProbe({
    id: "status:ci-html",
    name: "CI Status page (ci.smithers.sh/status)",
    group: "pricing-ci",
    url: "https://ci.smithers.sh/status",
    mustContain: ["<title>Smithers CI and Cloud status</title>", "<h1>Smithers CI and Cloud status</h1>", "<table>", "billing sign-in required"],
  }),
  {
    id: "status:ci-json",
    name: "CI Status API (ci.smithers.sh/api/status)",
    group: "pricing-ci",
    url: "https://ci.smithers.sh/api/status",
    method: "GET",
    kind: "json",
    expectedStatus: 200,
    slaMs: DEFAULT_API_SLA_MS,
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    jsonAssert: (data, _headers, ctx) => {
      if (typeof data !== "object" || data === null || Array.isArray(data)) {
        return "Expected /api/status JSON object"
      }
      const record = data as Record<string, unknown>
      if (record["overall"] !== "passing" && record["overall"] !== "degraded" && record["overall"] !== "unknown") {
        return "Unexpected overall status"
      }
      if (!Array.isArray(record["checks"]) || record["checks"].length === 0) {
        return "Expected non-empty checks array in /api/status"
      }
      const at = record["at"]
      if (typeof at !== "number" || !Number.isFinite(at)) {
        return "Missing or non-numeric snapshot timestamp `at` in /api/status"
      }
      if (record["overall"] !== "passing") return `CI status verdict is ${String(record["overall"])}`
      const names = new Set<string>()
      for (const check of record["checks"]) {
        if (typeof check?.name !== "string" || !check.name || names.has(check.name) || check.ok !== 1)
          return "Invalid or failing CI status check"
        names.add(check.name)
      }
      const ageMs = ctx.now() - at
      if (ageMs < 0) return "CI status snapshot is from the future"
      if (ageMs >= STATUS_FRESHNESS_MAX_AGE_MS) {
        return `CI status snapshot is stale (${Math.round(ageMs / 1000)}s old, max ${STATUS_FRESHNESS_MAX_AGE_MS / 1000}s)`
      }
      return null
    },
  },
  makeWaitlistProbe({
    id: "pricing:sh",
    name: "Smithers Cloud waitlist (smithers.sh/pricing)",
    group: "pricing-ci",
    url: "https://smithers.sh/pricing",
    mustContain: ["<title>Smithers Cloud waitlist", "Join the waitlist", "https://ci.smithers.sh/invite"],
  }),
  makeHtmlProbe({
    id: "ci:sh",
    name: "Smithers CI workspace (smithers.sh/ci)",
    group: "pricing-ci",
    url: "https://smithers.sh/ci",
    mustContain: ["<title>Smithers", "<div id=\"root\""],
  }),
  makeWaitlistProbe({
    id: "pricing:ci-cloud-docs",
    name: "Smithers Cloud access guide (ci.smithers.sh/docs/cloud)",
    group: "pricing-ci",
    url: "https://ci.smithers.sh/docs/cloud",
    mustContain: ["<title>Smithers CI · Smithers Cloud</title>", "Shared remote cache", "private waitlist", 'href="/invite"'],
  }),
  makeHtmlProbe({
    id: "ci:contact",
    name: "CI Contact page (ci.smithers.sh/contact)",
    group: "pricing-ci",
    url: "https://ci.smithers.sh/contact",
    mustContain: ["Work with us", "/api/inquiries"],
  }),
  makeWaitlistProbe({
    id: "ci:invite",
    name: "CI Cloud Invite page (ci.smithers.sh/invite)",
    group: "pricing-ci",
    url: "https://ci.smithers.sh/invite",
    mustContain: ["Smithers Cloud invite", "/api/invitations", "private waitlist", "https://smithers.sh/privacy/"],
  }),
]

/** Canonical smithers.sh docs entries from apps/site/docs/app/toc.ts & docs-sidebar.json. */
const SH_CANONICAL_DOCS: ReadonlyArray<readonly [id: string, path: string, titleMarker: string]> = [
  ["docs:sh-welcome", "/docs/", "Welcome to Smithers"],
  ["docs:sh-quickstart", "/docs/quickstart/", "Quickstart"],
  ["docs:sh-settings", "/docs/settings/", "Settings"],
  ["docs:sh-ecosystem", "/docs/ecosystem/", "The Smithers ecosystem"],
  ["docs:sh-local-quickstart", "/docs/local-quickstart/", "Run agents on your Mac"],
  ["docs:sh-self-host", "/docs/self-host/", "Self-host Smithers"],
  ["docs:sh-installation", "/docs/installation/", "Install Smithers"],
  ["docs:sh-durable-flows", "/docs/durable-flows/", "How durable flows work"],
  ["docs:sh-factory", "/docs/factory/", "Smithers Factory"],
  ["docs:sh-flows", "/docs/flows/", "Flows reference"],
  ["docs:sh-commands", "/docs/commands/", "Chat commands"],
  ["docs:sh-operator", "/docs/operator/", "Operator configuration"],
  ["docs:sh-http-api", "/docs/reference/http-api/", "HTTP and RPC endpoints"],
  ["docs:sh-cli", "/docs/reference/cli/", "CLI reference"],
  ["docs:sh-api", "/docs/reference/api/", "Library API"],
  ["docs:sh-agent-api", "/docs/reference/api/agent/", "@smthrs/agent"],
  ["docs:sh-changelog-rc0", "/changelogs/100-rc0/", "1.0.0-rc.0"],
  ["docs:sh-migration-page", "/migration/1.0/", "Upgrade from 0.x to 1.0"],
]

/** Canonical ci.smithers.sh docs entries from packages/ci/docs. */
const CI_CANONICAL_DOCS: ReadonlyArray<readonly [id: string, path: string, titleMarker: string]> = [
  ["docs:ci-index", "/docs", "Smithers CI"],
  ["docs:ci-quickstart", "/docs/getting-started/quickstart", "smithers-ci@"],
  ["docs:ci-affected", "/docs/getting-started/affected", "Run affected checks"],
  ["docs:ci-agents", "/docs/getting-started/agents", "Connect your coding agent"],
  ["docs:ci-as-code", "/docs/ci-as-code", "Configure your CI as code"],
  ["docs:ci-predictive", "/docs/predictive-ci", "Predictive CI"],
  ["docs:ci-benchmarks", "/docs/about/benchmarks", "Benchmarks"],
  ["docs:ci-reference-cli", "/docs/reference/cli", "Command reference"],
]

/** Subdomain docs redirects served by apps/site/docs-redirect. */
const SUBDOMAIN_DOCS_REDIRECTS: ReadonlyArray<readonly [slug: string, expectedLocation: string]> = [
  ["flows", "https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/docs"],
  ["agent", "https://github.com/smithersai/smithers/tree/main/packages/smithers/agent/docs"],
  ["cli", "https://github.com/smithersai/smithers/tree/main/packages/smithers/docs"],
  ["core", "https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/core/docs"],
]

const DOCS_PROBES: ReadonlyArray<ProbeDefinition> = [
  makeRedirectProbe({
    id: "docs:sh-root-redirect",
    name: "Docs root redirect (smithers.sh/docs -> /docs/)",
    group: "docs",
    url: "https://smithers.sh/docs",
    expectedStatus: [301, 307, 308],
    expectedRedirectLocation: /\/docs\/$/,
    verifyRedirectTarget: true,
  }),
  makeRedirectProbe({
    id: "docs:sh-migration-redirect",
    name: "Migration redirect (smithers.sh/migration/1.0)",
    group: "docs",
    url: "https://smithers.sh/migration/1.0",
    expectedStatus: [301, 307, 308],
    expectedRedirectLocation: /\/migration\/1\.0\/$/,
    verifyRedirectTarget: true,
  }),
  makeRedirectProbe({
    id: "docs:sh-threads-redirect",
    name: "Legacy docs redirect (/docs/how-it-works/threads)",
    group: "docs",
    url: "https://smithers.sh/docs/how-it-works/threads",
    expectedStatus: [301, 308],
    expectedRedirectLocation: /\/docs\/installation\/$/,
  }),
  makeRedirectProbe({
    id: "docs:sh-subpackages-redirect",
    name: "Legacy docs redirect (/docs/reference/subpackages)",
    group: "docs",
    url: "https://smithers.sh/docs/reference/subpackages",
    expectedStatus: [301, 308],
    expectedRedirectLocation: /\/docs\/reference\/api\/$/,
  }),
  ...SH_CANONICAL_DOCS.map(([id, path, marker]) =>
    makeHtmlProbe({
      id,
      name: `Docs smithers.sh${path}`,
      group: "docs",
      url: `https://smithers.sh${path}`,
      mustContain: [`<title>${marker}`, marker],
    })
  ),
  {
    id: "docs:sh-llms-txt",
    name: "Docs agent index (smithers.sh/llms.txt)",
    group: "docs",
    url: "https://smithers.sh/llms.txt",
    method: "GET",
    kind: "html",
    expectedStatus: 200,
    slaMs: DEFAULT_HTML_SLA_MS,
    timeoutMs: DEFAULT_HTML_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    mustContain: ["Smithers", "https://smithers.sh/docs"],
  },
  ...CI_CANONICAL_DOCS.map(([id, path, marker]) =>
    makeHtmlProbe({
      id,
      name: `CI Docs ci.smithers.sh${path}`,
      group: "docs",
      url: `https://ci.smithers.sh${path}`,
      mustContain: [marker],
    })
  ),
  makeRedirectProbe({
    id: "docs:ci-benchmarks-redirect",
    name: "CI Docs redirect (ci.smithers.sh/benchmarks)",
    group: "docs",
    url: "https://ci.smithers.sh/benchmarks",
    expectedStatus: [301, 302, 307, 308],
    expectedRedirectLocation: /\/docs\/about\/benchmarks$/,
  }),
  {
    id: "docs:ci-prompt-md",
    name: "CI Onboarding prompt (ci.smithers.sh/prompt.md)",
    group: "docs",
    url: "https://ci.smithers.sh/prompt.md",
    method: "GET",
    kind: "html",
    expectedStatus: 200,
    slaMs: DEFAULT_HTML_SLA_MS,
    timeoutMs: DEFAULT_HTML_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    mustContain: ["Smithers CI", "Complete Documentation"],
  },
  ...SUBDOMAIN_DOCS_REDIRECTS.map(([slug, location]) =>
    makeRedirectProbe({
      id: `docs-redirect:${slug}`,
      name: `Docs subdomain redirect (${slug}.smithers.sh)`,
      group: "docs",
      // The Flows root serves Studio. Its docs folder still redirects to GitHub.
      url: `https://${slug}.smithers.sh/${slug === "flows" ? "docs/" : ""}`,
      expectedStatus: [301, 302, 308],
      expectedRedirectLocation: location,
    })
  ),
]

const GITHUB_PROBES: ReadonlyArray<ProbeDefinition> = [
  {
    id: "github:repo-web",
    name: "GitHub repository page (smithersai/smithers)",
    group: "github",
    url: "https://github.com/smithersai/smithers",
    method: "GET",
    kind: "html",
    expectedStatus: 200,
    slaMs: DEFAULT_EXTERNAL_SLA_MS,
    timeoutMs: DEFAULT_EXTERNAL_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    mustContain: ["smithersai/smithers"],
  },
  {
    id: "github:repo-api",
    name: "GitHub repository metadata API",
    group: "github",
    url: "https://api.github.com/repos/smithersai/smithers",
    method: "GET",
    kind: "github-repo",
    expectedStatus: 200,
    slaMs: DEFAULT_EXTERNAL_SLA_MS,
    timeoutMs: DEFAULT_EXTERNAL_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    jsonAssert: (data) => {
      if (typeof data !== "object" || data === null) return "Invalid GitHub repo JSON payload"
      const repo = data as Record<string, unknown>
      if (repo["full_name"] !== "smithersai/smithers") {
        return `Unexpected repo full_name: ${String(repo["full_name"])}`
      }
      if (repo["default_branch"] !== "main") {
        return `Unexpected default_branch: ${String(repo["default_branch"])}`
      }
      return null
    },
  },
  {
    id: "github:latest-release",
    name: "GitHub latest release API",
    group: "github",
    url: "https://api.github.com/repos/smithersai/smithers/releases/latest",
    method: "GET",
    kind: "github-release",
    expectedStatus: 200,
    slaMs: DEFAULT_EXTERNAL_SLA_MS,
    timeoutMs: DEFAULT_EXTERNAL_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    jsonAssert: (data) => {
      if (typeof data !== "object" || data === null) return "Invalid GitHub release JSON payload"
      const rel = data as Record<string, unknown>
      if (typeof rel["tag_name"] !== "string" || rel["tag_name"].trim() === "") {
        return "Missing release tag_name"
      }
      if (typeof rel["html_url"] !== "string" || !rel["html_url"].startsWith("https://github.com/smithersai/smithers/")) {
        return `Unexpected release html_url: ${String(rel["html_url"])}`
      }
      if (rel["draft"] === true) {
        return "Latest GitHub release must not be a draft"
      }
      return null
    },
  },
]

const encodedRegistryPath = (name: string, tag: string): string =>
  `https://registry.npmjs.org/${name.replace("/", "%2f")}/${tag}`

const NPM_PROBES: ReadonlyArray<ProbeDefinition> = [
  {
    id: "npm:smithers-ci-latest",
    name: "npm smithers-ci@latest executable & tarball",
    group: "npm",
    url: encodedRegistryPath("smithers-ci", "latest"),
    method: "GET",
    kind: "npm-package",
    expectedStatus: 200,
    slaMs: DEFAULT_EXTERNAL_SLA_MS,
    timeoutMs: DEFAULT_EXTERNAL_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    npmSpec: {
      packageName: "smithers-ci",
      distTag: "latest",
      expectedBin: "smithers-ci",
      disallowZeroVersion: true,
      checkTarball: true,
    },
    diagnosticHint: "Promote a working release to smithers-ci@latest with bin[\"smithers-ci\"] (currently stuck on placeholder 0.0.0).",
  },
  {
    id: "npm:smithers-ci-next",
    name: "npm smithers-ci@next executable & tarball",
    group: "npm",
    url: encodedRegistryPath("smithers-ci", "next"),
    method: "GET",
    kind: "npm-package",
    expectedStatus: 200,
    slaMs: DEFAULT_EXTERNAL_SLA_MS,
    timeoutMs: DEFAULT_EXTERNAL_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    npmSpec: {
      packageName: "smithers-ci",
      distTag: "next",
      expectedBin: "smithers-ci",
      checkTarball: true,
      matchCliVersionFromProbeId: "npm:smthrs-cli-next",
    },
  },
  {
    id: "npm:smthrs-cli-latest",
    name: "npm @smthrs/cli@latest executable & tarball",
    group: "npm",
    url: encodedRegistryPath("@smthrs/cli", "latest"),
    method: "GET",
    kind: "npm-package",
    expectedStatus: 200,
    slaMs: DEFAULT_EXTERNAL_SLA_MS,
    timeoutMs: DEFAULT_EXTERNAL_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    npmSpec: {
      packageName: "@smthrs/cli",
      distTag: "latest",
      expectedBin: "smthrs",
      checkTarball: true,
    },
    diagnosticHint: "@smthrs/cli@latest (0.35.0) lacks bin[\"smthrs\"]; promote 1.0.x or check CLI wrapper pins.",
  },
  {
    id: "npm:smthrs-cli-next",
    name: "npm @smthrs/cli@next executable & tarball",
    group: "npm",
    url: encodedRegistryPath("@smthrs/cli", "next"),
    method: "GET",
    kind: "npm-package",
    expectedStatus: 200,
    slaMs: DEFAULT_EXTERNAL_SLA_MS,
    timeoutMs: DEFAULT_EXTERNAL_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    npmSpec: {
      packageName: "@smthrs/cli",
      distTag: "next",
      expectedBin: "smthrs",
      checkTarball: true,
    },
  },
  {
    id: "npm:smthrs-build-cli-latest",
    name: "npm @smthrs/build-cli@latest executable & tarball",
    group: "npm",
    url: encodedRegistryPath("@smthrs/build-cli", "latest"),
    method: "GET",
    kind: "npm-package",
    expectedStatus: 200,
    slaMs: DEFAULT_EXTERNAL_SLA_MS,
    timeoutMs: DEFAULT_EXTERNAL_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    npmSpec: {
      packageName: "@smthrs/build-cli",
      distTag: "latest",
      expectedBin: "smithers-build",
      checkTarball: true,
    },
  },
  {
    id: "npm:smthrs-build-cli-next",
    name: "npm @smthrs/build-cli@next executable & tarball",
    group: "npm",
    url: encodedRegistryPath("@smthrs/build-cli", "next"),
    method: "GET",
    kind: "npm-package",
    expectedStatus: 200,
    slaMs: DEFAULT_EXTERNAL_SLA_MS,
    timeoutMs: DEFAULT_EXTERNAL_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    npmSpec: {
      packageName: "@smthrs/build-cli",
      distTag: "next",
      expectedBin: "smithers-build",
      checkTarball: true,
    },
  },
  {
    id: "npm:smthrs-next",
    name: "npm smthrs@next wrapper & CLI pin",
    group: "npm",
    url: encodedRegistryPath("smthrs", "next"),
    method: "GET",
    kind: "npm-package",
    expectedStatus: 200,
    slaMs: DEFAULT_EXTERNAL_SLA_MS,
    timeoutMs: DEFAULT_EXTERNAL_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    npmSpec: {
      packageName: "smthrs",
      distTag: "next",
      expectedBin: "smthrs",
      checkTarball: true,
      matchCliVersionFromProbeId: "npm:smthrs-cli-next",
    },
  },
  {
    id: "npm:homepage-pinned-cli",
    name: "Homepage pinned smithers-ci executable on npm",
    group: "npm",
    url: "https://ci.smithers.sh/",
    method: "GET",
    kind: "pinned-cli",
    expectedStatus: 200,
    slaMs: DEFAULT_EXTERNAL_SLA_MS,
    timeoutMs: DEFAULT_EXTERNAL_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    pinnedCliSourceProbeId: "homepage:ci",
  },
]

const CLOUD_API_PROBES: ReadonlyArray<ProbeDefinition> = [
  {
    id: "api:smithers-sh-health",
    name: "Smithers.sh API health (/api/health)",
    group: "cloud-api",
    url: "https://smithers.sh/api/health",
    method: "GET",
    kind: "json",
    expectedStatus: 200,
    slaMs: DEFAULT_API_SLA_MS,
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    jsonAssert: (data) => {
      if (typeof data !== "object" || data === null) return "Expected JSON object from smithers.sh/api/health"
      const record = data as Record<string, unknown>
      if (record["ok"] !== true) return `Expected ok === true, got ${String(record["ok"])}`
      return null
    },
  },
  {
    id: "api:cloud-api-health",
    name: "Cloud API health (api.smithers.sh/api/health)",
    group: "cloud-api",
    url: "https://api.smithers.sh/api/health",
    method: "GET",
    kind: "json",
    expectedStatus: 200,
    slaMs: DEFAULT_API_SLA_MS,
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    jsonAssert: (data, headers) => {
      if (typeof data !== "object" || data === null) return "Expected JSON object from api.smithers.sh/api/health"
      const record = data as Record<string, unknown>
      if (record["service"] === "smithers-sh") return "Cloud API returned the workspace Hub response"
      if (headers.get("smithers-cache-contract") !== null) return "Cloud API returned the build cache response"
      if (record["ok"] !== true) return `Expected ok === true, got ${String(record["ok"])}`
      return null
    },
    diagnosticHint: "api.smithers.sh upstream returned an origin error (502/5xx) — verify backend origin health and routing.",
  },
  {
    id: "api:build-cache-health",
    name: "Remote build cache readiness (build.smithers.sh/healthz)",
    group: "cloud-api",
    url: "https://build.smithers.sh/healthz",
    method: "GET",
    kind: "json",
    expectedStatus: 200,
    slaMs: DEFAULT_API_SLA_MS,
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    verifyHeaders: {
      "smithers-cache-contract": /^result-only-v1$/,
    },
    jsonAssert: (data) => {
      if (typeof data !== "object" || data === null) return "Expected JSON object from build.smithers.sh/healthz"
      const record = data as Record<string, unknown>
      if (record["service"] === "smithers-sh") return "Build cache returned the workspace Hub response"
      if (record["ok"] !== true) return `Expected ok === true from build cache, got ${String(record["ok"])}`
      return null
    },
  },
  {
    id: "api:bugs-health",
    name: "Bug intake Worker readiness (bugs.smithers.sh/healthz)",
    group: "cloud-api",
    url: "https://bugs.smithers.sh/healthz",
    method: "GET",
    kind: "json",
    expectedStatus: 200,
    slaMs: DEFAULT_API_SLA_MS,
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    jsonAssert: (data) => {
      if (typeof data !== "object" || data === null) return "Expected JSON object from bugs.smithers.sh/healthz"
      const record = data as Record<string, unknown>
      if (record["ok"] !== true) return `Expected ok === true from bug intake, got ${String(record["ok"])}`
      return null
    },
  },
  {
    id: "api:ci-inquiries-preflight",
    name: "CI inquiry form validation (ci.smithers.sh/api/inquiries)",
    group: "cloud-api",
    url: "https://ci.smithers.sh/api/inquiries",
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: "",
    kind: "form-validation",
    expectedStatus: 400,
    slaMs: DEFAULT_API_SLA_MS,
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    jsonAssert: (data) => {
      if (typeof data !== "object" || data === null) return "Expected JSON from /api/inquiries"
      if ((data as Record<string, unknown>)["received"] !== false) {
        return "Expected { received: false } on empty inquiry preflight"
      }
      return null
    },
  },
  {
    id: "api:ci-invitations-preflight",
    name: "CI invitation form validation (ci.smithers.sh/api/invitations)",
    group: "cloud-api",
    url: "https://ci.smithers.sh/api/invitations",
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: "",
    kind: "form-validation",
    expectedStatus: 400,
    slaMs: DEFAULT_API_SLA_MS,
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    critical: true,
    requireNonEmpty: true,
    jsonAssert: (data) => {
      if (typeof data !== "object" || data === null) return "Expected JSON from /api/invitations"
      if ((data as Record<string, unknown>)["received"] !== false) {
        return "Expected { received: false } on empty invitation preflight"
      }
      return null
    },
  },
]

const TLS_HOSTS: ReadonlyArray<string> = [
  "ci.smithers.sh",
  "smithers.sh",
  "build.smithers.sh",
  "bugs.smithers.sh",
  "api.smithers.sh",
]

const TLS_PROBES: ReadonlyArray<ProbeDefinition> = TLS_HOSTS.map((host) => ({
  id: `tls:${host}`,
  name: `TLS certificate (${host})`,
  group: "tls",
  url: `https://${host}/`,
  kind: "tls",
  expectedStatus: 200,
  slaMs: DEFAULT_API_SLA_MS,
  timeoutMs: DEFAULT_API_TIMEOUT_MS,
  critical: true,
  tlsHost: host,
  minTlsDaysRemaining: 14,
}))

export const DEFAULT_CANARY_PROBES: ReadonlyArray<ProbeDefinition> = [
  ...HOMEPAGE_PROBES,
  ...PRICING_CI_PROBES,
  ...DOCS_PROBES,
  ...GITHUB_PROBES,
  ...NPM_PROBES,
  ...CLOUD_API_PROBES,
  ...TLS_PROBES,
]
