import type { Harness } from "@smthrs/rpc/LocalApp"
import { describe, expect, test } from "vitest"
import { selectHarness, selectHarnessWith, SUBSCRIPTION_HARNESS_IDS } from "../src/index.ts"
import type {
  HarnessEvidence,
  HarnessEvidenceTable,
  HarnessHost,
  HarnessId,
  HarnessSelectionRequest
} from "../src/index.ts"

/*
 * Selection over hand-written rows and evidence: no install, no network.
 */

const row = (id: HarnessId, status: Harness["status"]): Harness => ({
  id,
  displayName: id,
  binary: status === "unavailable" ? null : `/usr/bin/${id}`,
  version: null,
  status,
  account: status === "signed-in" ? { email: "person@example.com", label: "Private Org" } : null,
  launch: { argv: [id] }
})

const ROWS: ReadonlyArray<Harness> = [
  row("claude", "signed-in"),
  row("codex", "signed-in"),
  row("gemini", "api-key"),
  row("opencode", "signed-in"),
  row("amp", "api-key"),
  row("kimi", "binary-only"),
  row("pi", "unavailable")
]

const VERIFIED: HarnessEvidence = {
  account: "active",
  billing: "subscription",
  scope: "granted",
  reachable: true,
  quota: "available"
}

const ALL_UNKNOWN = ["signal-only", "billing-unknown", "scope-unknown", "reachability-unknown", "quota-unknown"]
const METERED_UNKNOWN = ALL_UNKNOWN.filter((code) => code !== "billing-unknown")

describe("selection is on request only", () => {
  test("a call without a trigger selects nothing and never reads the host", async () => {
    const untouched = new Proxy({} as HarnessHost, {
      get: () => {
        throw new Error("host read")
      }
    })
    const request = { candidates: ["claude"], personal: true } as unknown as HarnessSelectionRequest
    expect(await selectHarnessWith(untouched, request)).toEqual({ kind: "not-requested" })
    expect(selectHarness(request, ROWS)).toEqual({ kind: "not-requested" })
  })

  test("a binding limits both binary probes and credential reads", async () => {
    const paths: string[] = []
    const host: HarnessHost = {
      env: { PATH: "/usr/bin" },
      home: "/Users/u",
      platform: "darwin",
      listDir: (path) => {
        paths.push(path)
        return []
      },
      isFile: (path) => {
        paths.push(path)
        return path.startsWith("/usr/bin/")
      },
      readText: (path) => {
        paths.push(path)
        return null
      },
      version: async (path) => {
        paths.push(path)
        return "1.0.0"
      }
    }
    await selectHarnessWith(host, { trigger: "onboarding" })
    expect(paths).toEqual([])
    await selectHarnessWith(host, { trigger: "workflow", candidates: ["codex"], bound: "claude", personal: true })
    expect(paths).toContain("/usr/bin/claude")
    expect(paths.every((path) => path.includes("claude") || path.endsWith("/.nvm/versions/node"))).toBe(true)
  })

  test("a request with no candidates needs input", () => {
    expect(selectHarness({ trigger: "onboarding" }, ROWS)).toEqual({ kind: "needs-input", readiness: [] })
  })
})

describe("subscription first", () => {
  test("a subscription wins over a coexisting key and an earlier metered harness, leaking nothing", async () => {
    const files: Record<string, string> = {
      "/usr/bin/claude": "",
      "/usr/bin/codex": "",
      "/Users/u/.claude.json": JSON.stringify({
        oauthAccount: { emailAddress: "person@example.com", organizationName: "Private Org" }
      })
    }
    const host: HarnessHost = {
      env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-ant-secret", OPENAI_API_KEY: "sk-openai-secret" },
      home: "/Users/u",
      platform: "darwin",
      listDir: () => [],
      isFile: (path) => path in files,
      readText: (path) => files[path] ?? null,
      version: async () => "1.0.0"
    }
    const selection = await selectHarnessWith(host, {
      trigger: "workflow",
      candidates: ["codex", "claude"],
      personal: true,
      allowMetered: true
    })
    expect(selection).toEqual({
      kind: "selected",
      harness: "claude",
      credential: "subscription",
      verified: false,
      withholdEnv: ["ANTHROPIC_API_KEY"],
      readiness: [
        { harness: "codex", credential: "metered", state: "unverified", blockers: [], unknowns: METERED_UNKNOWN },
        { harness: "claude", credential: "subscription", state: "unverified", blockers: [], unknowns: ALL_UNKNOWN }
      ]
    })
    expect(JSON.stringify(selection)).not.toMatch(/person@|Private Org|sk-|\/usr\/bin|\/Users/)
  })

  test("the host adapter's evidence verifies the choice", async () => {
    const host: HarnessHost = {
      env: { PATH: "/usr/bin" },
      home: "/Users/u",
      platform: "darwin",
      listDir: () => [],
      isFile: (path) => path === "/usr/bin/codex",
      readText: (path) =>
        path === "/Users/u/.codex/auth.json" ? JSON.stringify({ tokens: { access_token: "t" } }) : null,
      version: async () => null,
      evidence: { codex: VERIFIED }
    }
    const request: HarnessSelectionRequest = {
      trigger: "onboarding",
      candidates: SUBSCRIPTION_HARNESS_IDS,
      personal: true
    }
    expect(await selectHarnessWith(host, request))
      .toMatchObject({ kind: "selected", harness: "codex", verified: true, withholdEnv: ["OPENAI_API_KEY"] })
  })

  test("only Claude Code and Codex sign-ins are subscriptions", () => {
    expect(SUBSCRIPTION_HARNESS_IDS).toEqual(["claude", "codex"])
    expect(selectHarness({ trigger: "workflow", bound: "opencode", personal: true }, ROWS)).toEqual({
      kind: "needs-input",
      readiness: [{
        harness: "opencode",
        credential: "metered",
        state: "blocked",
        blockers: ["metered-not-authorized"],
        unknowns: METERED_UNKNOWN
      }]
    })
  })

  test.each<[string, ReadonlyArray<HarnessId>, HarnessEvidenceTable, HarnessId, boolean]>([
    ["a ready subscription beats an earlier unverified one", ["claude", "codex"], { codex: VERIFIED }, "codex", true],
    [
      "an unverified subscription beats a ready metered key",
      ["gemini", "claude"],
      { gemini: VERIFIED },
      "claude",
      false
    ],
    ["a ready metered key beats an earlier unverified one", ["amp", "gemini"], { gemini: VERIFIED }, "gemini", true],
    ["equal subscriptions keep the workflow's order", ["codex", "claude"], {}, "codex", false],
    ["equal metered keys keep the workflow's order", ["amp", "gemini"], {}, "amp", false]
  ])("%s", (_name, candidates, evidence, harness, verified) => {
    expect(selectHarness({ trigger: "workflow", candidates, personal: true, allowMetered: true }, ROWS, evidence))
      .toMatchObject({ kind: "selected", harness, verified })
  })
})

describe("spending and hosting", () => {
  test("a metered key is never chosen without authorization", () => {
    expect(selectHarness({ trigger: "workflow", candidates: ["gemini"], personal: true }, ROWS, { gemini: VERIFIED }))
      .toEqual({
        kind: "needs-input",
        readiness: [{
          harness: "gemini",
          credential: "metered",
          state: "blocked",
          blockers: ["metered-not-authorized"],
          unknowns: []
        }]
      })
  })

  test("an authorized metered key withholds nothing", () => {
    expect(selectHarness({ trigger: "workflow", bound: "gemini", allowMetered: true }, ROWS, { gemini: VERIFIED }))
      .toMatchObject({ kind: "selected", harness: "gemini", credential: "metered", verified: true, withholdEnv: [] })
  })

  test("a sign-in the adapter knows is metered needs authorization", () => {
    const evidence: HarnessEvidenceTable = { claude: { ...VERIFIED, billing: "metered" } }
    expect(selectHarness({ trigger: "workflow", bound: "claude", personal: true }, ROWS, evidence)).toMatchObject({
      kind: "needs-input",
      readiness: [{ credential: "metered", blockers: ["metered-not-authorized"], unknowns: [] }]
    })
    expect(selectHarness({ trigger: "workflow", bound: "claude", allowMetered: true }, ROWS, evidence)).toMatchObject({
      kind: "selected",
      credential: "metered",
      withholdEnv: []
    })
  })

  test("a subscription is not used off its owner's machine", () => {
    const evidence: HarnessEvidenceTable = { claude: VERIFIED, gemini: VERIFIED }
    expect(selectHarness({ trigger: "workflow", candidates: ["claude", "gemini"] }, ROWS, evidence)).toMatchObject({
      kind: "needs-input",
      readiness: [
        { harness: "claude", credential: "subscription", blockers: ["subscription-personal-only"] },
        { harness: "gemini", credential: "metered", blockers: ["metered-not-authorized"] }
      ]
    })
    expect(
      selectHarness({ trigger: "workflow", candidates: ["claude", "gemini"], allowMetered: true }, ROWS, evidence)
    ).toMatchObject({ kind: "selected", harness: "gemini", credential: "metered" })
  })
})

describe("a bound harness", () => {
  test("is never replaced by a ready candidate", () => {
    expect(
      selectHarness(
        { trigger: "workflow", bound: "kimi", candidates: ["codex"], personal: true, allowMetered: true },
        ROWS,
        { codex: VERIFIED }
      )
    ).toEqual({
      kind: "needs-input",
      readiness: [{ harness: "kimi", credential: "none", state: "blocked", blockers: ["signed-out"], unknowns: [] }]
    })
  })

  test("is selected when ready", () => {
    expect(selectHarness({ trigger: "workflow", bound: "claude", personal: true }, ROWS, { claude: VERIFIED })).toEqual(
      {
        kind: "selected",
        harness: "claude",
        credential: "subscription",
        verified: true,
        withholdEnv: ["ANTHROPIC_API_KEY"],
        readiness: [{ harness: "claude", credential: "subscription", state: "ready", blockers: [], unknowns: [] }]
      }
    )
  })
})

describe("evidence", () => {
  test.each<[HarnessEvidence, string]>([
    [{ account: "expired" }, "expired"],
    [{ scope: "missing" }, "scope-missing"],
    [{ reachable: false }, "unreachable"],
    [{ quota: "exhausted" }, "quota-exhausted"],
    [{ quota: "rate-limited" }, "rate-limited"]
  ])("%j blocks with one known code and no retry", (fact, blocker) => {
    const evidence: HarnessEvidenceTable = { claude: { ...VERIFIED, ...fact }, codex: VERIFIED }
    expect(selectHarness({ trigger: "workflow", bound: "claude", personal: true }, ROWS, evidence)).toEqual({
      kind: "needs-input",
      readiness: [{
        harness: "claude",
        credential: "subscription",
        state: "blocked",
        blockers: [blocker],
        unknowns: []
      }]
    })
  })

  test.each<[HarnessId, HarnessEvidence, string]>([
    ["claude", { account: "signed-out" }, "signed-out"],
    ["claude", { supported: false }, "unsupported"],
    ["kimi", VERIFIED, "signed-out"],
    ["pi", VERIFIED, "not-installed"],
    ["hermes", VERIFIED, "unsupported"],
    ["made-up" as HarnessId, VERIFIED, "unsupported"]
  ])("%s with %j is %s", (bound, fact, blocker) => {
    expect(
      selectHarness(
        { trigger: "workflow", bound, personal: true, allowMetered: true },
        ROWS,
        { [bound]: fact } as HarnessEvidenceTable
      )
    ).toEqual({
      kind: "needs-input",
      readiness: [{ harness: bound, credential: "none", state: "blocked", blockers: [blocker], unknowns: [] }]
    })
  })

  test("unrecognized evidence stays unknown", () => {
    const evidence = {
      claude: { account: "maybe", billing: "free", scope: "some", reachable: "yes", quota: "plenty" }
    } as unknown as HarnessEvidenceTable
    expect(selectHarness({ trigger: "workflow", bound: "claude", personal: true }, ROWS, evidence)).toMatchObject({
      kind: "selected",
      verified: false,
      readiness: [{ state: "unverified", blockers: [], unknowns: ALL_UNKNOWN }]
    })
  })

  test("blockers and unknowns are reported together, each candidate once", () => {
    expect(
      selectHarness(
        { trigger: "workflow", candidates: ["claude", "claude"], personal: true },
        ROWS,
        { claude: { quota: "rate-limited" } }
      )
    ).toEqual({
      kind: "needs-input",
      readiness: [{
        harness: "claude",
        credential: "subscription",
        state: "blocked",
        blockers: ["rate-limited"],
        unknowns: ["signal-only", "billing-unknown", "scope-unknown", "reachability-unknown"]
      }]
    })
  })
})
