import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import ts from "typescript"
import {
  appURLOf,
  type Broken,
  brokenOn,
  describeBroken,
  describeNeed,
  dotEnvSets,
  guard,
  KNOWN_BROKEN,
  NEEDS,
  type NeedName,
  oldBuildDir,
  onThisMachine,
  parseDescription,
  readIdentity,
  readPlace,
  readRepositories,
  type RepositoryAnswer,
  scratchRepositoriesOf,
  type Run,
  scriptedAgent,
  stackRepository,
  stallMinutes,
  syncedRepository,
  sessionFiles,
  targetOf,
  UndeclaredNeed,
  unmetNeed,
} from "./target"
import { assertShipPrerequisites, assertShipSelection, shipAcceptance, SHIP_FEATURES, shipFeaturesOf, SHIP_TARGETS, shipInventory, shipTestIdentity, shipListingDiagnostics } from "./ship"

const local: Run = {
  target: "local",
  role: () => "admin",
  env: { CODE_STORAGE_ORG: "o", CODE_STORAGE_KEY: "k", E2E_DOT_ENV: join(tmpdir(), "e2e-no-such-dot-env") },
}
const deployedAs = (role: ReturnType<Run["role"]>, env: Run["env"] = {}): Run => ({ target: "deployment", role: () => role, env })

describe("ship acceptance", () => {
  it("reports listing failures with credential and header values redacted", () => {
    const env = { E2E_PERSONAL_MODEL_KEY: "private-key", AUTH_TOKEN: "private-token", UNUSED_SECRET: undefined, EMPTY_PASSWORD: "", NORMAL: "public-value" }
    const diagnostic = shipListingDiagnostics("load failed private-key\nauthorization: Bearer private-token", JSON.stringify({ errors: [{ message: "fixture failed private-key" }, {}] }), env)
    expect(diagnostic).toContain("load failed [redacted]")
    expect(diagnostic).toContain("authorization: [redacted]")
    expect(diagnostic).toContain("fixture failed [redacted]")
    expect(diagnostic).not.toContain("private-key")
    expect(diagnostic).not.toContain("private-token")
    expect(shipListingDiagnostics("stderr", "not-json private-key", env)).toBe("stderr")
    expect(shipListingDiagnostics("", "{}", {})).toBe("")
  })
  it("rejects filters declared in Playwright configuration as well as command-line selectors", () => {
    const project = { grep: /.*/, grepInvert: null, repeatEach: 1 }
    const config = { grep: /.*/, grepInvert: null, shard: null, projects: [project] }
    expect(() => assertShipSelection(config)).not.toThrow()
    expect(() => assertShipSelection({ ...config, grep: [/selected/] })).toThrow("unfiltered")
    expect(() => assertShipSelection({ ...config, grep: [/.*/] })).not.toThrow()
    expect(() => assertShipSelection({ ...config, grepInvert: /some/ })).toThrow("unfiltered")
    expect(() => assertShipSelection({ ...config, shard: { current: 1, total: 2 } })).toThrow("unfiltered")
    for (const changed of [{ grep: /some/ }, { grepInvert: /some/ }, { repeatEach: 2 }]) {
      expect(() => assertShipSelection({ ...config, projects: [{ ...project, ...changed }] })).toThrow("unfiltered")
    }
  })
  it("requires an explicit opt-in and refuses misspellings without echoing their values", () => {
    for (const value of [undefined, "", "0"]) expect(shipAcceptance({ E2E_SHIP_ACCEPTANCE: value })).toBe(false)
    expect(shipAcceptance({ E2E_SHIP_ACCEPTANCE: "1" })).toBe(true)
    for (const value of ["true", "01", "private-value"]) {
      expect(() => shipAcceptance({ E2E_SHIP_ACCEPTANCE: value })).toThrow("E2E_SHIP_ACCEPTANCE must be 1")
      try { shipAcceptance({ E2E_SHIP_ACCEPTANCE: value }) } catch (error) {
        expect(String(error)).not.toContain(value)
      }
    }
    expect(() => assertShipPrerequisites({})).not.toThrow()
    expect(() => assertShipPrerequisites({}, ["--grep", "some test"])).not.toThrow()
    for (const args of [["agent.spec.ts"], ["--project=deployment"], ["--grep", "theme by button"], ["--list"], ["--shard=1/2"]]) {
      expect(() => assertShipPrerequisites({ E2E_SHIP_ACCEPTANCE: "1" }, args)).toThrow("Ship acceptance runs the full suite")
    }
  })

  it("maps every required feature to existing specs and both production browser projects in one manifest", async () => {
    const specs = new Set(await readdir(new URL(".", import.meta.url)))
    expect(SHIP_TARGETS).toEqual(["deployment", "webkit"])
    expect(new Set(SHIP_FEATURES.map((feature) => feature.id)).size).toBe(SHIP_FEATURES.length)
    for (const feature of SHIP_FEATURES) {
      expect(feature.id).toMatch(/^SCOPE-[67]\//)
      expect(feature.specs.length).toBeGreaterThan(0)
      for (const spec of feature.specs) expect(specs.has(spec), `${feature.id}: ${spec}`).toBe(true)
    }
    expect(shipFeaturesOf("/repo/e2e/agent.spec.ts").map((feature) => feature.id)).toContain("SCOPE-6/1")
    expect(shipFeaturesOf("C:\\repo\\e2e\\flows.spec.ts").map((feature) => feature.id)).toContain("SCOPE-7/flows")
    expect(shipFeaturesOf("not-a-ship-spec.spec.ts")).toEqual([])
  })

  it("fails up front with missing credential/fixture names, once each, without exposing supplied values", () => {
    const env = { E2E_SHIP_ACCEPTANCE: "1", OPENAI_API_KEY: "private-value" }
    expect(() => assertShipPrerequisites(env)).toThrow("E2E_PERSONAL_MODEL_KEY")
    try { assertShipPrerequisites(env) } catch (error) {
      const message = String(error)
      expect(message).toContain("E2E_RUNNER_MIRROR")
      expect(message).toContain("E2E_ISSUES_REPOSITORY")
      expect(message).toContain("SCOPE-6/")
      expect(message.match(/E2E_PERSONAL_MODEL_KEY/g)).toHaveLength(1)
      expect(message).not.toContain(env.OPENAI_API_KEY)
    }
  })

  it("validates all declared fixture names and the real runner mirror before accepting prerequisites", () => {
    const dir = mkdtempSync(join(tmpdir(), "ship-prerequisites-"))
    try {
      mkdirSync(join(dir, ".jj"))
      const sessionFile = join(dir, "fixture-session.json")
      writeFileSync(sessionFile, "{}", { mode: 0o600 })
      const env: Record<string, string | undefined> = { E2E_SHIP_ACCEPTANCE: "1" }
      for (const feature of SHIP_FEATURES) for (const prerequisite of feature.prerequisites) {
        if (prerequisite.kind === "signIn") { env.E2E_GITHUB_PROFILE = dir; continue }
        if (prerequisite.kind === "privateFile") { env[prerequisite.name] = sessionFile; continue }
        if (prerequisite.kind === "enabled") { env[prerequisite.name] = "true"; continue }
        env[prerequisite.name] = prerequisite.kind === "mirror" ? dir : prerequisite.kind === "value" ? "private-value" : "test-account/scratch"
      }
      expect(() => assertShipPrerequisites(env)).not.toThrow()
      expect(() => assertShipPrerequisites({ ...env, E2E_RUNNER_MIRROR: "" })).toThrow("E2E_RUNNER_MIRROR")
      expect(() => assertShipPrerequisites({ ...env, E2E_RUNNER_MIRROR: join(dir, "missing") })).toThrow("E2E_RUNNER_MIRROR")
      mkdirSync(join(dir, "not-a-mirror"))
      writeFileSync(join(dir, "not-a-mirror", ".jj"), "")
      expect(() => assertShipPrerequisites({ ...env, E2E_RUNNER_MIRROR: join(dir, "not-a-mirror") })).toThrow("E2E_RUNNER_MIRROR")
      for (const value of ["", " ", "invalid", "a/b/c", "smithersai/smithers", "SMITHERSAI/repo"]) {
        expect(() => assertShipPrerequisites({ ...env, E2E_STACK_REPOSITORY: value })).toThrow("E2E_STACK_REPOSITORY")
      }
      expect(() => assertShipPrerequisites({ ...env, E2E_ABSENT_REPOSITORY: "not-a-repo" })).toThrow("E2E_ABSENT_REPOSITORY")
      expect(() => assertShipPrerequisites({ ...env, E2E_PERSONAL_MODEL_KEY: "  " })).toThrow("E2E_PERSONAL_MODEL_KEY")
      for (const value of [undefined, "", "false", "1", " true "]) {
        expect(() => assertShipPrerequisites({ ...env, E2E_SECRETS_EGRESS: value })).toThrow("E2E_SECRETS_EGRESS")
      }
      for (const path of ["relative.json", join(dir, "missing-session.json"), dir]) {
        expect(() => assertShipPrerequisites({ ...env, E2E_TEAMMATE_SESSION: path })).toThrow("E2E_TEAMMATE_SESSION")
      }
      const publicFile = join(dir, "public-session.json")
      writeFileSync(publicFile, "{}", { mode: 0o644 })
      chmodSync(publicFile, 0o644)
      expect(() => assertShipPrerequisites({ ...env, E2E_GUEST_SESSION: publicFile })).toThrow("E2E_GUEST_SESSION")
      expect(() => assertShipPrerequisites({ ...env, E2E_SYNCED_REPOSITORY: "smithersai/smithers" })).not.toThrow()
      const withoutProfile = { ...env, E2E_GITHUB_PROFILE: join(dir, "missing-profile") }
      writeFileSync(join(dir, "not-a-profile"), "")
      expect(() => assertShipPrerequisites({ ...env, E2E_GITHUB_PROFILE: join(dir, "not-a-profile") })).toThrow("E2E_GITHUB_PROFILE or stored session.json")
      expect(() => assertShipPrerequisites(withoutProfile)).toThrow("E2E_GITHUB_PROFILE or stored session.json")
      const session = { ...withoutProfile, E2E_PROD_URL: "https://ship-harness.invalid", E2E_SESSION_DIR: dir }
      expect(() => assertShipPrerequisites(session)).toThrow("E2E_GITHUB_PROFILE or stored session.json")
      mkdirSync(join(dir, "ship-harness.invalid"))
      writeFileSync(join(dir, "ship-harness.invalid", "session.json"), "{}")
      expect(() => assertShipPrerequisites(session)).not.toThrow()
      expect(() => assertShipPrerequisites({ ...session, E2E_FRESH_SIGN_IN: "1" })).toThrow("E2E_GITHUB_PROFILE or stored session.json")
      expect(() => assertShipPrerequisites({ ...session, E2E_PROD_URL: undefined, BASE_URL: "https://ship-harness.invalid" })).not.toThrow()
      expect(() => assertShipPrerequisites({ ...session, E2E_GITHUB_PROFILE: undefined })).not.toThrow()
      expect(() => assertShipPrerequisites({ ...env, E2E_FRESH_SIGN_IN: "1" })).not.toThrow()
      rmSync(join(dir, "ship-harness.invalid", "session.json"))
      mkdirSync(join(dir, "ship-harness.invalid", "session.json"))
      expect(() => assertShipPrerequisites(session)).toThrow("E2E_GITHUB_PROFILE or stored session.json")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("collects the complete required test inventory and distinguishes journeys within the same spec", () => {
    expect(shipInventory({ suites: [] })).toEqual([])
    expect(shipInventory({ suites: [{}] })).toEqual([])
    const inventory = shipInventory({ suites: [{ suites: [{ specs: [
      { file: "agent.spec.ts", title: "agent answers", line: 10, column: 3, tests: SHIP_TARGETS.map((projectName) => ({ projectName })) },
      { file: "agent.spec.ts", title: "agent resumes", line: 20, column: 3, tests: [{ projectName: "deployment" }] },
      { file: "not-required.spec.ts", title: "other", line: 1, column: 1, tests: [{ projectName: "deployment" }] },
    ] }] }] })
    expect(inventory).toHaveLength(3)
    expect(new Set(inventory.map(shipTestIdentity)).size).toBe(3)
    expect(shipTestIdentity({ file: "/e/agent.spec.ts", title: "suite › agent answers", name: "agent answers", project: "deployment", line: 10, column: 3 })).toBe(shipTestIdentity(inventory[0]!))
    expect(shipTestIdentity({ file: "agent.spec.ts", title: "ask" })).toBe('["agent.spec.ts","ask","",0,0]')
  })

  it("preserves developer/platform skips but fails a required ship spec on a missing need", () => {
    const spec = "/repo/e2e/agent.spec.ts"
    expect(unmetNeed("liveModel", spec, deployedAs("member"))).toBe(true)
    expect(unmetNeed("liveModel", spec, deployedAs("member", { E2E_SHIP_ACCEPTANCE: "0" }))).toBe(true)
    const acceptance = deployedAs("member", { E2E_SHIP_ACCEPTANCE: "1" })
    for (const need of ["liveModel", "personalModel", "devPeople"] as const) {
      expect(() => unmetNeed(need, spec, acceptance)).toThrow(`Ship acceptance requires ${need}:`)
    }
    expect(unmetNeed("liveModel", "/repo/e2e/non-required.spec.ts", acceptance)).toBe(true)
    expect(unmetNeed("member", spec, acceptance)).toBe(false)
    expect(unmetNeed("personalModel", spec, { ...acceptance, env: { ...acceptance.env, E2E_PERSONAL_MODEL_KEY: "test-only" } })).toBe(false)
    expect(unmetNeed("devPeople", spec, local)).toBe(false)
  })
})

describe("the target", () => {
  it("requires an explicitly named repository for synced item coverage", () => {
    for (const value of [undefined, "", "smithers", "a/b/c", "/a/b", "a/b?x=1"]) {
      const run = deployedAs("member", { E2E_SYNCED_REPOSITORY: value })
      expect(NEEDS.syncedRepository.met(run)).toBe(false)
      expect(() => syncedRepository(run)).toThrow(UndeclaredNeed)
    }
    const run = deployedAs("member", { E2E_SYNCED_REPOSITORY: "smithersai/smithers" })
    expect(NEEDS.syncedRepository.met(run)).toBe(true)
    expect(syncedRepository(run)).toBe("smithersai/smithers")
    expect(NEEDS.syncedRepository.met(local)).toBe(false)
    const previous = process.env.E2E_SYNCED_REPOSITORY
    try {
      delete process.env.E2E_SYNCED_REPOSITORY
      expect(() => syncedRepository()).toThrow(UndeclaredNeed)
      process.env.E2E_SYNCED_REPOSITORY = "smithersai/smithers"
      expect(syncedRepository()).toBe("smithersai/smithers")
    } finally {
      if (previous === undefined) delete process.env.E2E_SYNCED_REPOSITORY
      else process.env.E2E_SYNCED_REPOSITORY = previous
    }
  })
  it("is local without BASE_URL, and for this machine's dev server on any port, over https or http", () => {
    expect(targetOf({})).toBe("local")
    expect(targetOf({ BASE_URL: "https://localhost:1443" })).toBe("local")
    expect(targetOf({ BASE_URL: "http://127.0.0.1:1338/" })).toBe("local")
  })

  it("is a deployment for any other host, and E2E_TARGET overrides the URL either way", () => {
    expect(targetOf({ BASE_URL: "https://smithers.example.workers.dev" })).toBe("deployment")
    expect(targetOf({ BASE_URL: "https://localhost.example.com" })).toBe("deployment")
    expect(targetOf({ BASE_URL: "http://localhost:1338", E2E_TARGET: "deployment" })).toBe("deployment")
    expect(targetOf({ BASE_URL: "https://smithers.example.workers.dev", E2E_TARGET: "local" })).toBe("local")
    expect(targetOf({ E2E_TARGET: "" })).toBe("local")
  })

  it("ignores a BASE_URL that isn't an http(s) URL, such as the \"/\" Vite gives vitest", () => {
    expect(targetOf({ BASE_URL: "/" })).toBe("local")
    expect(appURLOf({ BASE_URL: "/" })).toBeUndefined()
    expect(appURLOf({ BASE_URL: "https://smithers.example.workers.dev" })).toBe("https://smithers.example.workers.dev")
  })

  it("refuses an E2E_TARGET it doesn't know", () => {
    expect(() => targetOf({ E2E_TARGET: "prod" })).toThrow('E2E_TARGET is "prod": it must be local or deployment')
  })

  it("trusts a self-signed certificate only on this machine", () => {
    expect(onThisMachine("https://localhost:1443")).toBe(true)
    expect(onThisMachine("https://127.0.0.1")).toBe(true)
    expect(onThisMachine("https://localhostile.dev")).toBe(false)
    expect(onThisMachine("https://smithers.example.workers.dev")).toBe(false)
  })
})

describe("needs", () => {
  it("requires an explicitly selected exclusive local fixture for timeline references", () => {
    expect(NEEDS.timelineVisualFixture.met(local)).toBe(false)
    for (const value of ["", "true", "shared"]) {
      expect(NEEDS.timelineVisualFixture.met({ ...local, env: { E2E_TIMELINE_VISUAL_FIXTURE: value } })).toBe(false)
    }
    expect(NEEDS.timelineVisualFixture.met({ ...local, env: { E2E_TIMELINE_VISUAL_FIXTURE: "fresh" } })).toBe(true)
    expect(NEEDS.timelineVisualFixture.met(deployedAs("member", { E2E_TIMELINE_VISUAL_FIXTURE: "fresh" }))).toBe(false)
    expect(NEEDS.timelineVisualFixture.blocked).toBe(true)
  })

  for (const [name, flag, value] of [
    ["notificationHistoryFixture", "E2E_NOTIFICATION_HISTORY_FIXTURE", "fresh"],
    ["codingModelFixture", "E2E_CODING_MODEL_FIXTURE", "fresh-without-code-storage"],
  ] as const) {
    it(name + " requires a fresh local dev build and its exact opt-in", () => {
      const need = NEEDS[name]
      const env = { [flag]: value }
      expect(need.blocked).toBe(true)
      expect(need.met({ ...local, devBuild: true, env })).toBe(true)
      expect(need.met({ ...local, devBuild: false, env })).toBe(false)
      expect(need.met({ ...local, env })).toBe(false)
      expect(need.met({ ...deployedAs("admin", env), devBuild: true })).toBe(false)
      for (const other of [undefined, "", "true", value + "-other"]) {
        expect(need.met({ ...local, devBuild: true, env: { [flag]: other } })).toBe(false)
      }
    })
  }

  it("declares browser-specific and existing-data prerequisites", () => {
    expect(NEEDS.chromium.met(local)).toBe(false)
    for (const name of ["chromium", "webkit", "firefox"]) {
      expect(NEEDS.chromium.met({ ...local, browserName: () => name })).toBe(name === "chromium")
    }
    expect(NEEDS.duplicateDrafts.met(local)).toBe(false)
    expect(NEEDS.inspectRun.met(local)).toBe(false)
    expect(NEEDS.duplicateDrafts.met({ ...local, env: { E2E_DUPLICATE_DRAFT_NAME: "existing duplicates" } })).toBe(true)
    expect(NEEDS.inspectRun.met({ ...local, env: { E2E_INSPECT_RUN: "existing-run" } })).toBe(true)
  })
  it("a feed key: alchemy dev's own locally unless FEED_KEYS replaced it, a named repository and key on a deployment", () => {
    expect(NEEDS.feedKey.met(local)).toBe(true)
    expect(NEEDS.feedKey.met({ ...local, env: { FEED_KEYS: "a/b=" } })).toBe(false)
    expect(NEEDS.feedKey.met({ ...local, env: { FEED_KEYS: "a/b=", E2E_FEED_KEY: "k" } })).toBe(true)
    expect(NEEDS.feedKey.met(deployedAs("member", {}))).toBe(false)
    expect(NEEDS.feedKey.met(deployedAs("member", { E2E_FEED_KEY: "k", E2E_FEED_REPOSITORY: "a/b/c" }))).toBe(false)
    expect(NEEDS.feedKey.met(deployedAs("member", { E2E_FEED_KEY: "k", E2E_FEED_REPOSITORY: "smithersai/vibelang" }))).toBe(true)
  })

  it("uses a declared writable scratch stack in a deployment, and Spoon-Knife locally", () => {
    expect(NEEDS.writableStack.met(local)).toBe(true)
    expect(stackRepository(local)).toBe("octocat/Spoon-Knife")
    expect(stackRepository()).toBe("octocat/Spoon-Knife")
    for (const repository of [undefined, "", "SmithersAI/smithers", "invalid", "a/b/c"]) {
      const run = deployedAs("member", { E2E_STACK_REPOSITORY: repository })
      expect(NEEDS.writableStack.met(run)).toBe(false)
      expect(() => stackRepository(run)).toThrow(UndeclaredNeed)
    }
    const scratch = deployedAs("member", { E2E_STACK_REPOSITORY: "roninjin10/smithers-github-tests" })
    expect(NEEDS.writableStack.met(scratch)).toBe(true)
    expect(stackRepository(scratch)).toBe("roninjin10/smithers-github-tests")
  })

  it("blocks production secret proof without an enabled scratch repository and its real Admin role", () => {
    expect(NEEDS.secretEgressDeployment.met(local)).toBe(true)
    const env = { E2E_SECRETS_EGRESS: "true", E2E_SECRETS_REPOSITORY: "tester/scratch", E2E_SECRETS_BRANCH: "proof" }
    const run = { ...deployedAs("admin", env), repository: () => ({ role: "admin" as const, synced: true }) }
    expect(NEEDS.secretEgressDeployment.blocked).toBe(true)
    expect(NEEDS.secretEgressDeployment.met(run)).toBe(true)
    for (const name of Object.keys(env)) expect(NEEDS.secretEgressDeployment.met({ ...run, env: { ...env, [name]: undefined } })).toBe(false)
    expect(NEEDS.secretEgressDeployment.met({ ...run, repository: () => ({ role: "member", synced: true }) })).toBe(false)
    expect(NEEDS.secretEgressDeployment.met({ ...run, env: { ...env, E2E_SECRETS_REPOSITORY: "smithersai/smithers" } })).toBe(false)
    expect(NEEDS.secretEgressDeployment.met({ ...run, env: { ...env, E2E_SECRETS_EGRESS: "false" } })).toBe(false)
  })

  it("requires the local secrets flag and fixture repository together", () => {
    for (const target of ["local", "deployment"] as const) {
      for (const flag of [undefined, "false", "true"]) {
        for (const repository of [undefined, "other/repo", "octocat/Spoon-Knife"]) {
          const run = { ...local, target, env: { SANDBOX_SECRETS: flag, GITHUB_REPOSITORY: repository } } as Run
          expect(NEEDS.sandboxSecrets.met(run)).toBe(target === "local" && flag === "true" && repository === "octocat/Spoon-Knife")
        }
      }
    }
  })

  it("are all met locally, where local development's Admin is signed in, but GitHub sign-in", () => {
    const unmet = (Object.keys(NEEDS) as Array<NeedName>).filter((name) => !NEEDS[name].met(local))
    expect(unmet).toEqual([
      "chromium",
      "duplicateDrafts",
      "inspectRun",
      "timelineVisualFixture",
      "notificationHistoryFixture",
      "codingModelFixture",
      "outsideRoles",
      "vibelangReader",
      "vibelangFeed",
      "sandboxSecrets",
      "webhookSecret",
      "alertProviders",
      "alertTriageIssue",
      "oldBuild",
      "githubSignIn",
      "aliasSignIn",
      "absentRepository",
      "unsyncedRepository",
      "failedRun",
      "repositoryRun",
      "emptySecretsRepository",
      "syncedRepository",
      "liveModel",
      "claudeSubscription",
      "codexSubscription",
      "personalModelKey",
      "hostedModelOff",
      "factoryRepository",
      "runnerRegistration",
      "agentRunner",
      "fleetStall",
      "fleetTelegram",
      "githubScratch",
      "vibelangRepository",
      "trackingRepository",
      "syncedScratch",
      "secondRepository",
      "dogfood",
      "repoFlows",
      "githubAppKey",
      "githubPushToken",
      "machineToken",
      "githubApp",
      "longRun",
      "docsSite",
    ])
  })

  it("meets the fleet's stall by a server started with it, or a deployment's own window with E2E_LONG=1", () => {
    for (const target of ["local", "deployment"] as const) {
      const run = { ...local, target }
      expect(NEEDS.fleetStall.met({ ...run, env: {} })).toBe(false)
      expect(NEEDS.fleetStall.met({ ...run, env: { AGENT_STALL_MINUTES: "10" } })).toBe(false)
      expect(NEEDS.fleetStall.met({ ...run, env: { AGENT_STALL_MINUTES: "1" } })).toBe(true)
      expect(NEEDS.fleetTelegram.met({ ...run, env: { E2E_FLEET_TELEGRAM_URL: "http://127.0.0.1:1340" } })).toBe(false)
      expect(NEEDS.fleetTelegram.met({
        ...run,
        env: { E2E_FLEET_TELEGRAM_URL: "http://127.0.0.1:1340", E2E_FLEET_TELEGRAM_CHAT: "-100123" },
      })).toBe(true)
    }
    expect(NEEDS.fleetStall.met(deployedAs("member", { E2E_LONG: "1" }))).toBe(true)
    expect(NEEDS.fleetStall.met({ ...local, env: { E2E_LONG: "1" } })).toBe(false)
    expect(stallMinutes({})).toBe(10)
    expect(stallMinutes({ AGENT_STALL_MINUTES: "1" })).toBe(1)
  })

  it("requires a scratch CI fixture independently of the deployment's pusher credentials", () => {
    for (const target of ["local", "deployment"] as const) {
      const run = { ...local, target }
      for (const repository of [undefined, "", "SmithersAI/smithers", "invalid", "a/b/c"]) {
        expect(NEEDS.repoFlows.met({ ...run, env: { E2E_REPO_FLOWS_REPOSITORY: repository } })).toBe(false)
      }
      expect(NEEDS.repoFlows.met({ ...run, env: { E2E_REPO_FLOWS_REPOSITORY: "acme/ci-tests" } })).toBe(true)
    }
  })

  it("declares App key credentials separately from a local person's push token", () => {
    const env = { GITHUB_APP_ID: "123", GITHUB_APP_PRIVATE_KEY: "test-only", E2E_GITHUB_TOKEN: "test-only" }
    expect(NEEDS.githubAppKey.met(deployedAs("admin", env))).toBe(true)
    expect(NEEDS.githubPushToken.met({ ...local, env })).toBe(true)
    for (const name of ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"]) {
      for (const value of [undefined, ""]) {
        expect(NEEDS.githubAppKey.met(deployedAs("admin", { ...env, [name]: value }))).toBe(false)
      }
    }
    expect(NEEDS.githubPushToken.met(local)).toBe(false)
    expect(NEEDS.githubPushToken.met({ ...local, env: { E2E_GITHUB_TOKEN: "" } })).toBe(false)
  })

  it("for the docs site, are met only by a deployment at its custom domain", () => {
    expect(NEEDS.docsSite.met(deployedAs("guest", { BASE_URL: "https://app.example.com" }))).toBe(true)
    expect(NEEDS.docsSite.met(deployedAs("guest", { BASE_URL: "https://smithers-mvp-prod.example.workers.dev" }))).toBe(false)
    expect(NEEDS.docsSite.met(deployedAs("guest"))).toBe(false)
    expect(NEEDS.docsSite.met({ ...local, env: { BASE_URL: "https://app.example.com" } })).toBe(false)
  })

  it("in a deployment, leave out every dev-only need, and meet a role need by the account's role", () => {
    const met = (role: ReturnType<Run["role"]>) => (Object.keys(NEEDS) as Array<NeedName>).filter((name) => NEEDS[name].met(deployedAs(role)))
    expect(met("guest")).toEqual(["outsideRoles", "vibelangFeed", "githubSignIn", "codeStorage", "absentRepository", "failedRun", "hostedModelOff", "githubApp"])
    expect(met(null)).toEqual(["outsideRoles", "vibelangFeed", "githubSignIn", "codeStorage", "absentRepository", "failedRun", "hostedModelOff", "githubApp"])
    expect(met("member")).toEqual(["outsideRoles", "vibelangFeed", "githubSignIn", "codeStorage", "absentRepository", "failedRun", "hostedModelOff", "githubApp", "member"])
    expect(met("maintainer")).toEqual(["outsideRoles", "vibelangFeed", "githubSignIn", "codeStorage", "absentRepository", "failedRun", "hostedModelOff", "githubApp", "member", "maintainer"])
    expect(met("admin")).toEqual(["outsideRoles", "vibelangFeed", "githubSignIn", "codeStorage", "absentRepository", "failedRun", "hostedModelOff", "githubApp", "member", "maintainer"])

    // An Admin turned the deployment's own model on; a local dev server answers with it unless told otherwise.
    expect(NEEDS.hostedModelOff.met(deployedAs("member", { E2E_HOSTED_MODEL: "on" }))).toBe(false)
    expect(NEEDS.hostedModelOff.met({ ...local, env: { HOSTED_MODEL_ENABLED: "false" } })).toBe(true)
  })

  it("for local development's people and sign-out, are unmet once the dev server signs in through GitHub", () => {
    const withApp: Run = { ...local, env: { GITHUB_APP_CLIENT_ID: "Iv1.x" } }
    expect(NEEDS.devPeople.met(withApp)).toBe(false)
    expect(NEEDS.devSignIn.met(withApp)).toBe(false)
    expect(NEEDS.noGitHubApp.met(local)).toBe(true)
    expect(NEEDS.noGitHubApp.met({ ...local, env: { GITHUB_APP_ID: "1" } })).toBe(false)
    expect(NEEDS.noGitHubApp.met({ ...local, env: { E2E_ISSUES_REPOSITORY: "a/b" } })).toBe(false)
  })

  it("blocks production sharing without distinct test-account settings and preserves local identity restrictions", () => {
    for (const [name, prefix] of [["sharingPeople", "E2E_TEAMMATE"], ["sharingGuest", "E2E_GUEST"]] as const) {
      expect(NEEDS[name].met(local)).toBe(true)
      expect(NEEDS[name].met({ ...local, env: { GITHUB_APP_CLIENT_ID: "configured" } })).toBe(false)
      expect(NEEDS[name].met(deployedAs("admin"))).toBe(false)
      expect(describeNeed(name)).toMatch(/^blocked /)
      expect(NEEDS[name].met(deployedAs("member", { [`${prefix}_LOGIN`]: "another-test", [`${prefix}_SESSION`]: "/private/session.json" }))).toBe(true)
      expect(NEEDS[name].met(deployedAs("member", { [`${prefix}_LOGIN`]: "another-test", [`${prefix}_SESSION`]: "relative.json" }))).toBe(false)
    }
    // Supporting real sessions never makes local developer cookies valid in production.
    expect(NEEDS.devPeople.met(deployedAs("admin", { E2E_TEAMMATE_LOGIN: "other", E2E_TEAMMATE_SESSION: "/private/session.json" }))).toBe(false)
    expect(NEEDS.sharingModels.met(local)).toBe(true)
    expect(NEEDS.sharingModels.met(deployedAs("member"))).toBe(false)
    expect(describeNeed("sharingModels")).toMatch(/^blocked /)
  })

  it("for roles on another repository: proved against a deployment, where roles are per repository; VibeLang's maintainer, locally or at run time", () => {
    // Local development without the App keeps its people's roles on every repository (decision 0079).
    expect(NEEDS.outsideRoles.met(local)).toBe(false)
    expect(NEEDS.outsideRoles.met(deployedAs("member"))).toBe(true)
    expect(NEEDS.outsideRoles.met(deployedAs(null))).toBe(true)
    // Against a deployment the journey asks the deployment at run time (e2e/vibelang.ts `requiresMaintainer`); the
    // role on the deployment's own repository decides nothing.
    expect(NEEDS.vibelangMaintainer.met(local)).toBe(true)
    expect(NEEDS.vibelangMaintainer.met(deployedAs("admin"))).toBe(false)
    expect(NEEDS.vibelangMaintainer.blocked).toBe(true)
  })

  it("for the dev server's own settings, are met only locally with those settings; the webhook's secret, wherever it is set", () => {
    expect(NEEDS.webhookSecret.met({ ...local, env: { E2E_GITHUB_WEBHOOK_SECRET: "s" } })).toBe(true)
    expect(NEEDS.webhookSecret.met(deployedAs("admin", { E2E_GITHUB_WEBHOOK_SECRET: "s" }))).toBe(true)
    expect(NEEDS.webhookSecret.met(deployedAs("admin", { E2E_GITHUB_WEBHOOK_SECRET: "" }))).toBe(false)
    const providers = { ALERT_TELEGRAM_API_URL: "http://localhost:9", ALERT_EMAIL_API_URL: "http://localhost:9", MODEL_SPEND_ALERTS: "true" }
    expect(NEEDS.alertProviders.met({ ...local, env: providers })).toBe(true)
    expect(NEEDS.alertProviders.met({ ...local, env: { ...providers, ALERT_EMAIL_API_URL: "http://localhost:8" } })).toBe(false)
    expect(NEEDS.alertProviders.met({ ...local, env: { ...providers, MODEL_SPEND_ALERTS: "false" } })).toBe(false)
  })

  it("deployment answers need an explicit personal key, never a hosted credential", () => {
    expect(NEEDS.personalModel.met(local)).toBe(true)
    for (const env of [{}, { E2E_PERSONAL_MODEL_KEY: "" }, { OPENAI_API_KEY: "test-only", CEREBRAS_API_KEY: "test-only" }]) {
      expect(NEEDS.personalModel.met(deployedAs("member", env))).toBe(false)
      expect(NEEDS.liveModel.met(deployedAs("member", env))).toBe(false)
    }
    expect(NEEDS.personalModel.met(deployedAs("member", { E2E_PERSONAL_MODEL_KEY: "test-only" }))).toBe(true)
    expect(describeNeed("personalModel")).toContain("E2E_PERSONAL_MODEL_KEY")
  })

  it("for a person's own model, are met by a key for it in the environment, wherever the run is", () => {
    for (const run of [local, deployedAs("member")]) {
      expect(NEEDS.personalModelKey.met(run)).toBe(false)
      expect(NEEDS.personalModelKey.met({ ...run, env: { E2E_PERSONAL_MODEL_KEY: "k" } })).toBe(true)
      expect(NEEDS.personalModelKey.met({ ...run, env: { OPENAI_API_KEY: "k" } })).toBe(false)
      expect(NEEDS.personalModelKey.met({ ...run, env: { OPENAI_API_KEY: "" } })).toBe(false)
    }
  })

  it("for the live model, are met by a deployment, or locally by the model key in the environment or the dev server's .env", () => {
    expect(NEEDS.liveModel.met(deployedAs("member"))).toBe(false)
    expect(NEEDS.liveModel.met(deployedAs("member", { E2E_PERSONAL_MODEL_KEY: "test-only" }))).toBe(true)
    expect(NEEDS.liveModel.met(local)).toBe(false)
    expect(NEEDS.liveModel.met({ ...local, env: { ...local.env, CEREBRAS_API_KEY: "k" } })).toBe(true)
    expect(NEEDS.liveModel.met({ ...local, env: { ...local.env, CEREBRAS_API_KEY: "" } })).toBe(false)
    const dir = mkdtempSync(join(tmpdir(), "e2e-dot-env-"))
    try {
      const file = join(dir, ".env")
      const sets = (text: string) => {
        writeFileSync(file, text)
        return dotEnvSets(file, "CEREBRAS_API_KEY")
      }
      expect(sets("CEREBRAS_API_KEY=k\n")).toBe(true)
      expect(sets("A=1\r\n  export CEREBRAS_API_KEY = \"k\"\r\n")).toBe(true)
      expect(sets("CEREBRAS_API_KEY='k'")).toBe(true)
      expect(sets("CEREBRAS_API_KEY=\n")).toBe(false)
      expect(sets("CEREBRAS_API_KEY=\"\"")).toBe(false)
      expect(sets("CEREBRAS_API_KEY=''")).toBe(false)
      expect(sets("CEREBRAS_API_KEY= # unset")).toBe(false)
      expect(sets("# CEREBRAS_API_KEY=k")).toBe(false)
      expect(sets("OTHER_CEREBRAS_API_KEY=k")).toBe(false)
      expect(NEEDS.liveModel.met({ ...local, env: { ...local.env, E2E_DOT_ENV: file } })).toBe(false)
      sets("CEREBRAS_API_KEY=k")
      expect(NEEDS.liveModel.met({ ...local, env: { ...local.env, E2E_DOT_ENV: file } })).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    expect(dotEnvSets(join(tmpdir(), "e2e-no-such-dot-env"), "CEREBRAS_API_KEY")).toBe(false)
  })

  it("for the old build, are met only where its index.html is on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2e-old-build-"))
    try {
      expect(NEEDS.oldBuild.met({ ...local, env: { OLD_BUILD_DIR: dir } })).toBe(false)
      writeFileSync(join(dir, "index.html"), "<!doctype html>")
      expect(NEEDS.oldBuild.met({ ...local, env: { OLD_BUILD_DIR: dir } })).toBe(true)
      expect(NEEDS.oldBuild.met(deployedAs("admin", { OLD_BUILD_DIR: dir }))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    expect(oldBuildDir({})).toMatch(/Desktop\/smithers-mvp\/builds\/c6940ac53e5a$/)
  })

  it("for a dev build's switches, are met by alchemy dev on this machine even when it signs in through GitHub", () => {
    expect(NEEDS.scriptedAgent.met({ ...deployedAs("member"), devBuild: true })).toBe(true)
    expect(NEEDS.faults.met({ ...deployedAs("member"), devBuild: true })).toBe(true)
    expect(NEEDS.scriptedAgent.met({ ...deployedAs("member"), devBuild: false })).toBe(false)
  })

  it("for the factory, are met only on a live instance whose repository is a scratch one", () => {
    expect(NEEDS.factoryRepository.met(deployedAs("member", { E2E_FACTORY_REPOSITORY: "codeplanesmithers/factory" }))).toBe(true)
    expect(NEEDS.factoryRepository.met(deployedAs("member", { E2E_FACTORY_REPOSITORY: "smithersai/smithers" }))).toBe(false)
    expect(NEEDS.factoryRepository.met({ ...local, env: { E2E_FACTORY_REPOSITORY: "codeplanesmithers/factory" } })).toBe(false)
  })

  it("for the dogfood loop, are met only in a deployment told by name to write to smithersai/smithers", () => {
    expect(NEEDS.dogfood.met(deployedAs("member", { E2E_DOGFOOD: "smithersai/smithers" }))).toBe(true)
    expect(NEEDS.dogfood.met(deployedAs("member", { E2E_DOGFOOD: "1" }))).toBe(false)
    expect(NEEDS.dogfood.met(deployedAs("member"))).toBe(false)
    expect(NEEDS.dogfood.met({ ...local, env: { E2E_DOGFOOD: "smithersai/smithers" } })).toBe(false)
  })

  it("for asking, are met locally, and in a deployment only once it has its own conversation, else blocked", () => {
    expect(NEEDS.ownConversation.met(local)).toBe(true)
    expect(NEEDS.ownConversation.met(deployedAs("member"))).toBe(false)
    expect(NEEDS.ownConversation.met({ ...deployedAs("member"), ownConversation: () => false })).toBe(false)
    expect(NEEDS.ownConversation.met({ ...deployedAs("member"), ownConversation: () => true })).toBe(true)
    expect(NEEDS.ownConversation.blocked).toBe(true)
  })

  it("for Code Storage, are met locally only with its organization and key set", () => {
    expect(NEEDS.codeStorage.met({ ...local, env: { CODE_STORAGE_ORG: "o" } })).toBe(false)
    expect(NEEDS.codeStorage.met({ ...local, env: { CODE_STORAGE_ORG: "o", CODE_STORAGE_KEY: "" } })).toBe(false)
  })

  it("requires the synced scratch for projected issues and rejects a second repository", () => {
    const env = { E2E_ISSUES_REPOSITORY: "owner/scratch", E2E_SYNCED_REPOSITORY: "OWNER/Scratch" }
    const run = deployedAs("maintainer", env)
    expect(NEEDS.syncedScratch.met(run)).toBe(true)
    expect(NEEDS.githubScratch.met(run)).toBe(true)
    expect(NEEDS.syncedScratch.met(deployedAs("maintainer", { E2E_ISSUES_REPOSITORY: "owner/scratch", GITHUB_REPOSITORY: "owner/scratch" }))).toBe(true)
    expect(NEEDS.secondRepository.met(run)).toBe(false)
    const second = deployedAs("maintainer", { ...env, E2E_SYNCED_REPOSITORY: "smithersai/smithers" })
    expect(NEEDS.syncedScratch.met(second)).toBe(false)
    expect(NEEDS.secondRepository.met(second)).toBe(true)
    expect(NEEDS.syncedScratch.met(deployedAs("maintainer"))).toBe(false)
    expect(NEEDS.syncedScratch.met(deployedAs("maintainer", { E2E_ISSUES_REPOSITORY: "SmithersAI/smithers", E2E_SYNCED_REPOSITORY: "smithersai/smithers" }))).toBe(false)
    expect(NEEDS.syncedScratch.met({ ...local, env })).toBe(false)
  })

  it("marks VibeLang roles broken only on deployments of another repository", () => {
    const entry = KNOWN_BROKEN.vibelangRoles!
    expect(entry.in).toEqual(["deployment"])
    expect(brokenOn("vibelangRoles", deployedAs("member"))).toBe(true)
    expect(brokenOn("vibelangRoles", local)).toBe(false)
    expect(brokenOn("vibelangRoles", deployedAs("member", { GITHUB_REPOSITORY: "smithersai/smithers", E2E_SYNCED_REPOSITORY: "smithersai/vibelang" }))).toBe(true)
    expect(() => brokenOn("unknown", local)).toThrow("No known-broken entry unknown")
    expect(brokenOn("vibelangRoles", deployedAs("member", { E2E_SYNCED_REPOSITORY: "SmithersAI/VibeLang" }))).toBe(false)
    expect(brokenOn("vibelangRoles", deployedAs("maintainer", { GITHUB_REPOSITORY: "smithersai/vibelang" }))).toBe(false)
  })

  it("for a scratch repository's Admin, are met by the role the deployment answered there, never the session's", () => {
    const answered = (answers: Record<string, RepositoryAnswer>) => (name: string) => answers[name]
    const env = { E2E_STACK_REPOSITORY: "Owner/Scratch", E2E_FACTORY_REPOSITORY: "Owner/Scratch", E2E_RUNNER_MIRROR: "/mirror" }
    const admin = { ...deployedAs("member", env), repository: answered({ "owner/scratch": { role: "admin", synced: true } }) }
    expect(NEEDS.stackAdmin.met(admin)).toBe(true)
    expect(NEEDS.agentRunner.met(admin)).toBe(true)
    expect(NEEDS.runnerRegistration.met(admin)).toBe(true)
    // No mirror needed: it starts no runner.
    expect(NEEDS.runnerRegistration.met({ ...admin, env: { ...env, E2E_RUNNER_MIRROR: "" } })).toBe(true)
    // An Admin of the deployment's own repository is no Admin of the scratch one.
    const member = { ...deployedAs("admin", env), repository: answered({ "owner/scratch": { role: "member", synced: true } }) }
    expect(NEEDS.stackAdmin.met(member)).toBe(false)
    expect(NEEDS.agentRunner.met(member)).toBe(false)
    expect(NEEDS.runnerRegistration.met(member)).toBe(false)
    // Nothing answered (the setup hasn't asked, or the deployment couldn't say): skipped, never assumed.
    expect(NEEDS.stackAdmin.met(deployedAs("admin", env))).toBe(false)
    expect(NEEDS.agentRunner.met({ ...deployedAs("admin", env), repository: answered({}) })).toBe(false)
    expect(NEEDS.agentRunner.met({ ...admin, env: { ...env, E2E_RUNNER_MIRROR: "" } })).toBe(false)
    expect(NEEDS.stackAdmin.met({ ...admin, env: { E2E_STACK_REPOSITORY: "smithersai/scratch" }, repository: answered({ "smithersai/scratch": { role: "admin", synced: true } }) })).toBe(false)
    expect(NEEDS.stackAdmin.met(local)).toBe(true)
  })

  it("for the synced scratch, are met by a scratch repository the deployment said it syncs", () => {
    const env = { E2E_ISSUES_REPOSITORY: "owner/scratch" }
    const synced = (value: boolean) => ({ ...deployedAs("member", env), repository: (name: string) => (name === "owner/scratch" ? { role: "admin" as const, synced: value } : undefined) })
    expect(NEEDS.syncedScratch.met(synced(true))).toBe(true)
    expect(NEEDS.secondRepository.met(synced(true))).toBe(true)
    expect(NEEDS.syncedScratch.met(synced(false))).toBe(false)
    expect(NEEDS.syncedScratch.met(deployedAs("member", env))).toBe(false)
  })

  it("for a second repository, are met only when the scratch repository isn't the deployment's own", () => {
    const scratch = { E2E_ISSUES_REPOSITORY: "roninjin10/smithers-github-tests" }
    expect(NEEDS.secondRepository.met(deployedAs("member", scratch))).toBe(true)
    expect(NEEDS.secondRepository.met(deployedAs("member", { ...scratch, E2E_SYNCED_REPOSITORY: "Roninjin10/Smithers-GitHub-Tests" }))).toBe(false)
    expect(NEEDS.secondRepository.met(deployedAs("member"))).toBe(false)
    expect(NEEDS.secondRepository.met({ ...local, env: scratch })).toBe(false)
  })

  it("for GitHub writes, are met only in a deployment with a scratch repository that isn't smithersai's", () => {
    expect(NEEDS.githubScratch.met(deployedAs("member", { E2E_ISSUES_REPOSITORY: "roninjin10/smithers-github-tests" }))).toBe(true)
    expect(NEEDS.githubScratch.met(deployedAs("member", { E2E_ISSUES_REPOSITORY: "SmithersAI/smithers" }))).toBe(false)
    expect(NEEDS.githubScratch.met(deployedAs("member"))).toBe(false)
    for (const repository of ["", "owner", "owner/repo/extra", "owner/repo?query"]) {
      expect(NEEDS.githubScratch.met(deployedAs("member", { E2E_ISSUES_REPOSITORY: repository }))).toBe(false)
    }
    expect(NEEDS.githubScratch.met({ ...local, env: { E2E_ISSUES_REPOSITORY: "roninjin10/smithers-github-tests" } })).toBe(false)
  })

  it("for ChatApi's records, are met locally, and in a deployment when a Cloudflare tail can open: a token and the account", () => {
    expect(NEEDS.localLogs.met(local)).toBe(true)
    expect(NEEDS.localLogs.met(deployedAs("member", { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" }))).toBe(true)
    expect(NEEDS.localLogs.met(deployedAs("member", { CLOUDFLARE_API_TOKEN: "t" }))).toBe(false)
    expect(NEEDS.localLogs.met(deployedAs("member", { CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "a" }))).toBe(false)
  })

  it("for a deployment's long windows, are met only against a deployment with E2E_LONG=1", () => {
    expect(NEEDS.longRun.met(deployedAs("member", { E2E_LONG: "1" }))).toBe(true)
    expect(NEEDS.longRun.met(deployedAs("member"))).toBe(false)
    expect(NEEDS.longRun.met({ ...local, env: { E2E_LONG: "1" } })).toBe(false)
  })

  it("read the role only when a role need asks, so a dev-only need never needs the setup", () => {
    const run: Run = { target: "deployment", role: () => { throw new Error("no identity") }, env: {} }
    expect(NEEDS.faults.met(run)).toBe(false)
    expect(() => NEEDS.member.met(run)).toThrow("no identity")
  })

  it("each say why, and missing account or fixture prerequisites block the run", () => {
    for (const name of Object.keys(NEEDS) as Array<NeedName>) expect(NEEDS[name].reason.length, name).toBeGreaterThan(20)
    expect((Object.keys(NEEDS) as Array<NeedName>).filter((name) => NEEDS[name].blocked)).toEqual(["timelineVisualFixture", "notificationHistoryFixture", "codingModelFixture", "sharingPeople", "sharingGuest", "sharingModels", "vibelangMaintainer", "secretEgressDeployment", "absentRepository", "unsyncedRepository", "failedRun", "repositoryRun", "emptySecretsRepository", "syncedRepository", "member", "ownConversation", "maintainer"])
  })
})

describe("descriptions", () => {
  // A temporary registry entry exercises description parsing independently of the current known failures.
  const registry = KNOWN_BROKEN as Record<string, Broken>
  beforeAll(() => {
    registry.clones = { in: ["deployment"], reason: "the deployment's clones never finish (an example entry)" }
  })
  afterAll(() => {
    delete registry.clones
  })

  it("name the need, and the summary reads the name back", () => {
    expect(describeNeed("faults")).toMatch(/^needs faults: the app's faulty services/)
    expect(describeNeed("member")).toMatch(/^blocked member: /)
    expect(describeBroken("clones")).toBe("broken clones: the deployment's clones never finish (an example entry)")
    expect(parseDescription(describeNeed("faults"))).toEqual({ kind: "needs", name: "faults" })
    expect(parseDescription(describeNeed("member"))).toEqual({ kind: "blocked", name: "member" })
    expect(parseDescription(describeBroken("clones"))).toEqual({ kind: "broken", name: "clones" })
  })

  it("name no known-broken entry once it is deleted", () => {
    expect(parseDescription("broken remoteFlows: every remote flow fails MigrationError")).toBeUndefined()
  })

  it("that name no declared need, or the wrong kind for it, are not declarations", () => {
    expect(parseDescription(undefined)).toBeUndefined()
    expect(parseDescription("BASE_URL is a deployment")).toBeUndefined()
    expect(parseDescription("needs telepathy: it reads minds")).toBeUndefined()
    expect(parseDescription("needs member: it asks")).toBeUndefined()
    expect(parseDescription("blocked faults: it throws a switch")).toBeUndefined()
    expect(parseDescription("broken faults: it throws a switch")).toBeUndefined()
  })

  it("every known-broken entry names its targets and why", () => {
    for (const [name, entry] of Object.entries(KNOWN_BROKEN)) {
      expect(entry.in.length, name).toBeGreaterThan(0)
      expect(entry.reason.length, name).toBeGreaterThan(20)
    }
  })
})

describe("guard", () => {
  it("lets a helper run where its need is met, and otherwise fails saying which requires is missing", () => {
    expect(() => guard("faults", local)).not.toThrow()
    const thrown = (() => {
      try {
        guard("faults", deployedAs("member"))
      } catch (error) {
        return error
      }
    })()
    expect(thrown).toBeInstanceOf(UndeclaredNeed)
    expect((thrown as UndeclaredNeed).need).toBe("faults")
    expect((thrown as Error).message).toContain('Declare it with requires("faults")')
  })
})

describe("the scripted agent's address", () => {
  it("opens the app, or adds to a page's own address, with the script named", () => {
    expect(scriptedAgent("echo", "/app", local)).toBe("/app?agent=echo")
    expect(scriptedAgent("sandbox-once", "", local)).toBe("?agent=sandbox-once")
  })

  it("can't be opened against a deployment's build", () => {
    expect(() => scriptedAgent("echo", "/app", deployedAs("admin"))).toThrow(UndeclaredNeed)
  })
})

describe("the scratch repositories' answers", () => {
  it("name each scratch repository the run names once, lowercase, never a smithersai one", () => {
    expect(scratchRepositoriesOf({
      E2E_ISSUES_REPOSITORY: "Owner/Scratch",
      E2E_STACK_REPOSITORY: "owner/scratch",
      E2E_FACTORY_REPOSITORY: "smithersai/smithers",
    })).toEqual(["owner/scratch"])
    expect(scratchRepositoriesOf({ E2E_STACK_REPOSITORY: "not a repository" })).toEqual([])
    expect(scratchRepositoriesOf({ E2E_VIBELANG_REPOSITORY: "Owner/Vibe", E2E_ISSUES_REPOSITORY: "smithersai/vibelang" })).toEqual(["owner/vibe"])
  })

  it("read what the setup wrote, by lowercase name, and nothing before it ran", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2e-repositories-"))
    try {
      const path = join(dir, "repositories.json")
      expect(readRepositories(path)).toEqual({})
      writeFileSync(path, JSON.stringify({ checkedAt: 1, repositories: { "Owner/Scratch": { role: "admin", synced: true }, "o/none": { role: null, synced: false } } }))
      expect(readRepositories(path)).toEqual({ "owner/scratch": { role: "admin", synced: true }, "o/none": { role: null, synced: false } })
      writeFileSync(path, JSON.stringify({}))
      expect(readRepositories(path)).toEqual({})
      for (const answer of [{ role: "owner", synced: true }, { role: "admin" }]) {
        writeFileSync(path, JSON.stringify({ repositories: { "o/r": answer } }))
        expect(() => readRepositories(path)).toThrow("not what the e2e setup wrote")
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("the stored session's files", () => {
  const root = mkdtempSync(join(tmpdir(), "e2e-target-"))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it("sit in one folder per host, outside the repository, under E2E_SESSION_DIR when it is set", () => {
    const files = sessionFiles("https://smithers.example.workers.dev/app", { E2E_SESSION_DIR: root })
    expect(files).toEqual({
      dir: join(root, "smithers.example.workers.dev"),
      session: join(root, "smithers.example.workers.dev", "session.json"),
      identity: join(root, "smithers.example.workers.dev", "identity.json"),
      conversation: join(root, "smithers.example.workers.dev", "conversation.json"),
      repositories: join(root, "smithers.example.workers.dev", "repositories.json"),
      settings: join(root, "smithers.example.workers.dev", "e2e.env"),
    })
    expect(sessionFiles("http://localhost:1338", { E2E_SESSION_DIR: root }).dir).toBe(join(root, "localhost_1338"))
    expect(sessionFiles("https://smithers.example.workers.dev", {}).dir).toMatch(/\.smithers-e2e\/smithers\.example\.workers\.dev$/)
  })

  it("hold an identity the setup wrote, or none yet", () => {
    const path = join(root, "identity.json")
    expect(readIdentity(path)).toBeUndefined()
    writeFileSync(path, JSON.stringify({ origin: "https://a.dev", login: "codeplanesmithers", personId: "p1", role: "guest", signedInAt: 1 }))
    expect(readIdentity(path)).toEqual({ origin: "https://a.dev", login: "codeplanesmithers", personId: "p1", role: "guest" })
    writeFileSync(path, JSON.stringify({ origin: "https://a.dev", login: "codeplanesmithers", personId: "p1" }))
    expect(readIdentity(path)?.role).toBeNull()
  })

  it("hold the place a deployment run asks in, or none until the setup could track one", () => {
    const path = join(root, "conversation.json")
    expect(readPlace(path)).toBeUndefined()
    writeFileSync(path, JSON.stringify({ path: "/roninjin10/smithers-github-tests/tree/smithers-e2e", conversationId: "c1", extra: 1 }))
    expect(readPlace(path)).toEqual({ path: "/roninjin10/smithers-github-tests/tree/smithers-e2e", conversationId: "c1" })
    writeFileSync(path, JSON.stringify({ path: "/x" }))
    expect(() => readPlace(path)).toThrow("is not a place the e2e setup wrote")
  })

  it("refuse an identity file the setup didn't write", () => {
    const path = join(root, "bad.json")
    for (const bad of [{ login: "x", personId: "p" }, { origin: "o", login: "x", personId: "p", role: "owner" }, { origin: "o", personId: "p" }]) {
      writeFileSync(path, JSON.stringify(bad))
      expect(() => readIdentity(path)).toThrow("is not an identity the e2e setup wrote")
    }
  })
})

/** Read syntax rather than matching text: renamed and derived test APIs obey the same policy. */
const directSkips = (text: string): ReadonlyArray<string> => {
  const source = ts.createSourceFile("journey.spec.ts", text, ts.ScriptTarget.Latest, true)
  const names = new Set<string>()
  const namespaces = new Set<string>()
  const skips = new Set<string>()
  const declarations: Array<ts.VariableDeclaration | { name: ts.Identifier; initializer: ts.Expression }> = []
  const calls: ts.CallExpression[] = []
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      const bindings = node.importClause?.namedBindings
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text)
      if (bindings && ts.isNamedImports(bindings)) for (const entry of bindings.elements) {
        if (["test", "strictTest"].includes((entry.propertyName ?? entry.name).text)) names.add(entry.name.text)
      }
    }
    if (ts.isVariableDeclaration(node)) declarations.push(node)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      declarations.push({ name: node.left, initializer: node.right })
    }
    if (ts.isCallExpression(node)) calls.push(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  const isApi = (node: ts.Expression): boolean => {
    if (ts.isIdentifier(node)) return names.has(node.text)
    if (ts.isPropertyAccessExpression(node)) return (ts.isIdentifier(node.expression) &&
      namespaces.has(node.expression.text) && ["test", "strictTest"].includes(node.name.text)) ||
      ["describe", "parallel", "serial"].includes(node.name.text) && isApi(node.expression)
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "extend") return isApi(node.expression.expression)
    return false
  }
  const isSkip = (node: ts.Expression): boolean =>
    ts.isIdentifier(node) && skips.has(node.text) ||
    ts.isPropertyAccessExpression(node) && node.name.text === "skip" && isApi(node.expression) ||
    ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === "skip" && isApi(node.expression)
  let previous: number
  do {
    previous = names.size + skips.size
    for (const entry of declarations) {
      if (!entry.initializer) continue
      if (ts.isIdentifier(entry.name)) {
        if (isApi(entry.initializer)) names.add(entry.name.text)
        if (isSkip(entry.initializer)) skips.add(entry.name.text)
      }
      if (ts.isObjectBindingPattern(entry.name) && isApi(entry.initializer)) for (const binding of entry.name.elements) {
        const key = binding.propertyName ?? binding.name
        if (ts.isIdentifier(binding.name) && (ts.isIdentifier(key) || ts.isStringLiteral(key)) && key.text === "skip") skips.add(binding.name.text)
      }
    }
  } while (previous !== names.size + skips.size)
  return calls.filter(call => isSkip(call.expression)).map(call => call.getText(source))
}

it("finds raw skips through renamed, namespace and extended test APIs", () => {
  for (const code of [
    'import { test } from "./fixtures"; test.describe.skip("journey", () => {})',
    'import { test } from "./fixtures"; const { skip: omit } = test; omit(true)',
    'import { test } from "./fixtures"; const { "skip": omit } = test; omit(true)',
    'import { test } from "./fixtures"; let omit; omit = test.skip; omit(true)',
    'import { test } from "./fixtures"; const omit = test.skip; omit(true)',
    'import { test } from "./fixtures"; test.skip(true, "missing")',
    'import { test as pageTest } from "./fixtures"; pageTest.skip(true, "missing")',
    'import { strictTest as base } from "./watch"; const test = base.extend({}); test.skip(true)',
    'import * as fixtures from "./fixtures"; fixtures.test["skip"](true)',
    'import { test as base } from "./fixtures"; const b = a; const a = base; b.skip(true)',
  ]) expect(directSkips(code), code).toHaveLength(1)
  expect(directSkips('const text = "test.skip("; // pageTest.skip()')).toEqual([])
})

// The suite's one way to tell targets apart and skip (docs/rules.md, test.e2e-declared-needs): every spec skips only by
// `requires`, and none decides for itself whether its target is local.
describe("the specs", () => {
  const specs = async () => {
    const dir = new URL(".", import.meta.url).pathname
    const names = (await readdir(dir)).filter((name) => name.endsWith(".spec.ts"))
    return Promise.all(names.map(async (name) => ({ name, source: await readFile(join(dir, name), "utf8") })))
  }

  it("docs search declares its separately hosted docs site before navigation", async () => {
    const source = (await specs()).find(({ name }) => name === "docs-search-titles.spec.ts")!.source
    expect(source).toMatch(/requires\("docsSite"\)/)
    expect(source.indexOf('requires("docsSite")')).toBeLessThan(source.indexOf("page.goto"))
  })

  it("upgrade and first-paint faults never intercept requests", async () => {
    const selected = (await specs()).filter(({ name }) => ["device-upgrade-todos.spec.ts", "first-paint.spec.ts"].includes(name))
    expect(selected).toHaveLength(2)
    for (const { source } of selected) {
      expect(source).not.toMatch(/\.(route|routeFromHAR|routeWebSocket)\s*\(/)
    }
  })

  it("skip only by declaring a need", async () => {
    const offenders = (await specs()).filter(({ source }) => directSkips(source).length > 0).map(({ name }) => name)
    expect(offenders, "use requires(...) from e2e/target.ts instead of test.skip").toEqual([])
  })

  // docs/rules.md, test.e2e-fails-on-server-errors: a spec's test comes from e2e/fixtures.ts, e2e/devices.ts or
  // e2e/watch.ts, each of which fails it on a server, console or page error it didn't declare.
  it("build on a test that checks for server, console and page errors, never Playwright's own", async () => {
    const offenders = (await specs())
      .filter(({ source }) => /import\s*\{[^}]*\btest\b[^}]*\}\s*from\s*"@playwright\/test"/.test(source))
      .map(({ name }) => name)
    expect(offenders, "import test from ./fixtures, ./devices or ./watch (strictTest)").toEqual([])
  })

  it("never tell local from deployed by the URL themselves", async () => {
    const offenders = (await specs()).filter(({ source }) => /localhost\|127|process\.env\.BASE_URL|E2E_SESSION_COOKIE|\bDEV_URL\b/.test(source)).map(({ name }) => name)
    expect(offenders, "use target, requires and the stored session from e2e/target.ts").toEqual([])
  })
})


describe("retained production prerequisites", () => {
  it("requires explicit unsynced and empty-secret repositories", () => {
    for (const [need, variable] of [["unsyncedRepository", "E2E_UNSYNCED_REPOSITORY"], ["emptySecretsRepository", "E2E_EMPTY_SECRETS_REPOSITORY"]] as const) {
      for (const name of [undefined, "", "owner", "owner/repo/other", "owner/repo?token=secret"]) {
        expect(NEEDS[need].met(deployedAs("member", { [variable]: name }))).toBe(false)
      }
      expect(NEEDS[need].met(deployedAs("member", { [variable]: "owner/fixture" }))).toBe(true)
    }
  })
  it("provisions absence and run history at test time instead of skipping unset fixture ids", () => {
    for (const value of [undefined, "", "owner/fixture"]) {
      expect(NEEDS.absentRepository.met(deployedAs("member", { E2E_ABSENT_REPOSITORY: value }))).toBe(true)
    }
    for (const value of ["owner", "owner/repo/other", "owner/repo?token=secret"]) {
      expect(NEEDS.absentRepository.met(deployedAs("member", { E2E_ABSENT_REPOSITORY: value }))).toBe(false)
    }
    for (const [need, variable] of [["failedRun", "E2E_FAILED_RUN"], ["repositoryRun", "E2E_REPOSITORY_RUN"]] as const) {
      for (const id of [undefined, ""]) expect(NEEDS[need].met(deployedAs("member", { [variable]: id }))).toBe(need === "failedRun")
      expect(NEEDS[need].met(deployedAs("member", { [variable]: "repo:fixture:1" }))).toBe(true)
    }
  })
  it("requires an existing machine-token file without reading its value", () => {
    const directory = mkdtempSync(join(tmpdir(), "machine-token-need-"))
    const file = join(directory, "token")
    try {
      for (const path of [undefined, "", file]) {
        expect(NEEDS.machineToken.met(deployedAs("member", { E2E_MACHINE_TOKEN_FILE: path }))).toBe(false)
      }
      writeFileSync(file, "", { mode: 0o600 })
      expect(NEEDS.machineToken.met(deployedAs("member", { E2E_MACHINE_TOKEN_FILE: file }))).toBe(true)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
})

describe("addressed-ask prerequisites", () => {
  it("allows development or an explicit repository and existing token file", () => {
    expect(NEEDS.askToken.met(local)).toBe(true)
    const directory = mkdtempSync(join(tmpdir(), "ask-token-need-"))
    const file = join(directory, "token")
    try {
      const env = { E2E_MACHINE_TOKEN_FILE: file, E2E_ASK_REPOSITORY: "acme/widgets" }
      expect(NEEDS.askToken.met(deployedAs("maintainer", env))).toBe(false)
      writeFileSync(file, "", { mode: 0o600 })
      expect(NEEDS.askToken.met(deployedAs("maintainer", env))).toBe(true)
      for (const repository of [undefined, "", "acme/widgets/extra"]) {
        expect(NEEDS.askToken.met(deployedAs("maintainer", { ...env, E2E_ASK_REPOSITORY: repository }))).toBe(false)
      }
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
})


it("uses the live repository role for the declared Guest-refusal prerequisite", () => {
  expect(NEEDS.vibelangReader.met(local)).toBe(false)
  for (const role of [null, "guest", "member", "maintainer", "admin"] as const) {
    const run = { ...deployedAs("admin"), repository: () => ({ role, synced: true }) }
    expect(NEEDS.vibelangReader.met(run)).toBe(role === null || role === "guest")
  }
  expect(parseDescription(describeNeed("vibelangReader"))).toEqual({ kind: "needs", name: "vibelangReader" })
})
