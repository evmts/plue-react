import { readFileSync } from "node:fs"
import wasmfile from "@jitl/quickjs-wasmfile-release-sync"
import { RetryPolicy } from "@smthrs/flow"
import { QuickJSVariant } from "@smthrs/harness"
import { type CiJob } from "@smthrs/sandbox"
import { ConfigProvider, Effect, Exit, Layer, Logger, Option, Schema } from "effect"
import { SqlClient } from "effect/sql"
import type { QuickJSSyncVariant } from "quickjs-emscripten-core"
import { beforeEach, expect, test } from "vitest"
import { hostedFiles, hostedJobs } from "../../../../packages/ci/src/live/Hosted.ts"
import * as RepoRuns from "../RepoRuns.vibe"
import * as ExecutionHost from "../ExecutionHost.vibe"
import { runFlow } from "../test/flowHost.ts"
import * as Store from "../github/Store.vibe"
import { REPOSITORY, reset, services as githubServices } from "../github/test/fixtures.ts"
import { INSTALLATION_ID, scriptedGitHub } from "../github/test/scriptedGitHub.ts"
import { testFile, uuid } from "../test/harness.ts"
import * as Dispatch from "./Dispatch.vibe"
import * as Hosted from "./HostedPolicy.vibe"
import * as RepoFlow from "./RepoFlow.vibe"

const runtime = testFile("ci_hosted_policy")
const input = { workspace: false, packageJson: '{"scripts":{"test":"true","lint":"false"}}', files: ["package-lock.json"] }
const files = Object.fromEntries(hostedFiles(input).map(({ path, content }) => [path, content]))
const repository = { full_name: "acme/widgets", default_branch: "main" }
const installation = { id: INSTALLATION_ID }
const variant = QuickJSVariant.layerVariant(wasmfile as unknown as QuickJSSyncVariant)

beforeEach(async () => {
  await reset(runtime)
  await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, sql => sql`DELETE FROM hosted_ci_pending`))
  await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, sql => sql`DELETE FROM runs WHERE execution IS NOT NULL`))
})

async function fixture(source = files) {
  const github = scriptedGitHub(REPOSITORY.owner, REPOSITORY.name)
  const sha = github.push("main", source)
  const { services } = await githubServices(runtime, github)
  const starts: Array<RepoFlow.RunRequest> = []
  const hosted: Hosted.Policy = { perHour: 1, mayAct: (id) => id === REPOSITORY.id }
  const settings = {
    ...services, hosted, repositories: new Set<string>(),
    start: (_flow: unknown, intent: { payload: unknown }) => Effect.sync(() => {
      starts.push(Schema.decodeUnknownSync(RepoFlow.RunRequest)(intent.payload))
    }),
  }
  const impl = Dispatch.steps(settings)
  const request = Option.getOrThrow(Dispatch.requestOf("push", uuid(), {
    repository, installation, before: "c".repeat(40), after: sha, ref: "refs/heads/main",
  }))
  const pull = Option.getOrThrow(Dispatch.requestOf("pull_request", uuid(), {
    repository, installation, action: "synchronize",
    pull_request: { number: 2, author_association: "MEMBER", head: { sha, repo: repository }, base: { ref: "main" } },
  }))
  const remember = () => runtime.runPromise(Store.rememberInstallation(REPOSITORY.id, INSTALLATION_ID))
  const plan = (value: RepoFlow.RunRequest, policy = hosted) => runtime.runPromise(
    RepoFlow.steps({ ...services, hosted: policy, machines: ["gate"] }).plan({ request: value }).pipe(Effect.provide(variant)),
  )
  return { github, sha, settings, impl, request, pull, starts, remember, plan }
}

test("deployment capacity defaults to zero and only accepts a bounded integer", async () => {
  const read = (config: Record<string, string>) => Effect.runPromise(Dispatch.hostedPerHour.pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(config)),
  ))
  expect(await read({})).toBe(0)
  expect(await read({ REPO_FLOWS_HOSTED_CI_PER_HOUR: "60" })).toBe(60)
  for (const value of ["-1", "61", "1.5"]) await expect(read({ REPO_FLOWS_HOSTED_CI_PER_HOUR: value })).rejects.toBeDefined()
})

test("an explicit hosted scope limits admission without granting custom dispatch", async () => {
  const warnings: string[] = []
  const logger = Logger.make(({ message }) => void warnings.push(String(message)))
  const read = (config: Record<string, string>) => Effect.runPromise(Dispatch.hostedSettings.pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(config)),
    Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
  ))
  await read({})
  expect(warnings).toEqual([])
  const global = await read({ REPO_FLOWS_HOSTED_CI_PER_HOUR: "2" })
  expect(warnings).toEqual(["ci.hosted.no_invited_repositories"])
  expect(global.perHour).toBe(2)
  expect(global.mayAct("github/acme/widgets")).toBe(false)
  const invited = await read({ REPO_FLOWS_HOSTED_CI_PER_HOUR: "2", REPO_FLOWS_HOSTED_CI_REPOSITORIES: "Acme/Widgets" })
  expect(warnings).toHaveLength(1)
  expect(invited.mayAct("github/acme/widgets")).toBe(true)
  expect(invited.mayAct("github/acme/other")).toBe(false)
  const scoped = { REPO_FLOWS_HOSTED_CI_SCOPED_PER_HOUR: "5" }
  expect((await read(scoped)).mayAct("github/acme/widgets")).toBe(false)
  await expect(read({ REPO_FLOWS_HOSTED_CI_SCOPED_PER_HOUR: "61" })).rejects.toBeDefined()
  for (const value of ["", "  ", "acme/*,invalid", "other/widgets"]) {
    const policy = await read({ ...scoped, REPO_FLOWS_HOSTED_CI_REPOSITORIES: value })
    expect(policy.mayAct("github/acme/widgets")).toBe(false)
  }
  const policy = await read({ ...scoped, REPO_FLOWS_HOSTED_CI_PER_HOUR: "2", REPO_FLOWS_HOSTED_CI_REPOSITORIES: " Acme/Widgets, other/Repo " })
  expect(policy.perHour).toBe(5)
  expect(policy.mayAct("github/acme/widgets")).toBe(true)
  expect(policy.mayAct("github/other/repo")).toBe(true)
  expect(policy.mayAct("github/acme/widgets-extra")).toBe(false)
  expect(policy.mayAct("gitlab/acme/widgets")).toBe(false)
})

test("requires the signed installation, deployment policy and trust before reading GitHub", async () => {
  const { request, settings, impl, github, remember } = await fixture()
  expect(request.installationId).toBe(INSTALLATION_ID)
  const denied = { outcome: "not_allowed", flows: [] }
  expect(await runtime.runPromise(impl.match({ request }))).toEqual(denied)
  await remember()
  const { installationId: _, ...missing } = request
  for (const wrong of [missing, { ...request, installationId: 22 }, { ...request, trusted: false }, { ...request, tag: "v1" }]) {
    expect(await runtime.runPromise(impl.match({ request: wrong }))).toEqual(denied)
  }
  for (const hosted of [{ ...settings.hosted, mayAct: () => false }, { ...settings.hosted, perHour: 0 }]) {
    expect(await runtime.runPromise(Dispatch.steps({ ...settings, hosted }).match({ request }))).toEqual(denied)
  }
  expect(github.calls).toEqual([])
  expect(await runtime.runPromise(impl.start({ request, flows: ["ci"] }))).toEqual([])
})

test("requires an explicit default-branch opt-in and ignores custom and post-merge flows", async () => {
  const { request, impl, github, remember } = await fixture()
  await remember()
  expect(Hosted.enabledBy("{")).toBe(false)
  const manifest = { apiVersion: 1, contributes: { triggers: ["custom", "ci"].map(flow => ({ on: "github.push", flow })) } }
  const update = (value: unknown, entries: Record<string, string | null>) =>
    github.push("main", { ...entries, ".smithers/factory.json": JSON.stringify(value) })
  update(manifest, files)
  expect(await runtime.runPromise(impl.match({ request }))).toEqual({ flows: [], outcome: "none" })
  update({ ...manifest, hostedCi: 1 }, { ".smithers/workflows/ci.ts": null })
  expect(await runtime.runPromise(impl.match({ request }))).toEqual({ flows: [], outcome: "unreadable" })
  update({ ...manifest, hostedCi: 1, on: { "change.landed": { flow: "release" } } }, {
    ...files, ".smithers/workflows/custom.ts": "custom", ".smithers/workflows/release.ts": "release",
  })
  const matched = await runtime.runPromise(impl.match({ request }))
  expect(matched).toMatchObject({ outcome: "matched", flows: ["ci"], hosted: { installationId: INSTALLATION_ID } })
  expect(await runtime.runPromise(impl.start({ ...matched, request, flows: ["release"] }))).toEqual([])
})

test("carries the reviewed source and signed binding through durable dispatch", async () => {
  const { request, settings, starts, remember, sha } = await fixture()
  await remember()
  const ran = await runFlow(
    Dispatch.Dispatch,
    request,
    ExecutionHost.withTriggers({ flows: [], registration: Layer.empty }, Effect.succeed(settings)).registration,
    { executionId: Dispatch.dispatchExecutionId(request.delivery) },
  )
  const id = Effect.runSync(Hosted.runId(request.repo, sha))
  expect(ran.exit).toEqual(Exit.succeed([id]))
  expect(starts).toMatchObject([{
    run: id, sha, secrets: false,
    hosted: { installationId: INSTALLATION_ID, digest: Effect.runSync(Hosted.digest(files[".smithers/workflows/ci.ts"]!)) },
  }])
}, 60_000)

test("the repository projection admits only ci and launches one reviewed eight-shard plan per commit", async () => {
  const source = Object.fromEntries([".smithers/factory.json", ".smithers/workflows/ci.ts"].map(path =>
    [path, readFileSync(new URL("../../../../" + path, import.meta.url), "utf8")]))
  const { request, pull, settings, sha, remember, starts, plan } = await fixture(source)
  const hosted = await Effect.runPromise(Dispatch.hostedSettings.pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({
      REPO_FLOWS_HOSTED_CI_PER_HOUR: "0",
      REPO_FLOWS_HOSTED_CI_SCOPED_PER_HOUR: "1",
      REPO_FLOWS_HOSTED_CI_REPOSITORIES: repository.full_name,
    })),
  ))
  const impl = Dispatch.steps({ ...settings, hosted })
  await remember()
  const id = Effect.runSync(Hosted.runId(request.repo, sha))
  const attempts = await Promise.all([request, pull].map(async event => {
    const matched = await runtime.runPromise(impl.match({ request: event }))
    expect(matched).toMatchObject({ outcome: "matched", flows: ["ci"], hosted: { installationId: INSTALLATION_ID } })
    return runtime.runPromise(impl.start({ ...matched, request: event }))
  }))
  expect(attempts).toEqual([[id], [id]])
  expect(starts).toHaveLength(1)
  expect(starts[0]).toMatchObject({ run: id, sha, secrets: false, flow: "ci" })
  const planned = await plan(starts[0]!, hosted)
  expect(planned._tag).toBe("planned")
  if (planned._tag !== "planned") return
  expect(Hosted.permitted(planned.jobs)).toBe(true)
  expect(planned.jobs.map(job => job.steps.map(step => step.run))).toEqual(
    Array.from({ length: 8 }, (_, i) => [
      "CI=true pnpm install --frozen-lockfile",
      `CI=true smthrs ci //... --shard ${i}/8 --ui plain`,
    ]),
  )
})

test("deduplicates a push and PR under concurrent admission and atomically bounds starts", async () => {
  const { request, pull, impl, sha, remember, starts, plan } = await fixture()
  await remember()
  const pushMatch = await runtime.runPromise(impl.match({ request }))
  const prMatch = await runtime.runPromise(impl.match({ request: pull }))
  expect(pushMatch).toEqual(prMatch)
  const id = Effect.runSync(Hosted.runId(request.repo, sha))
  expect(id).toBe(Effect.runSync(Hosted.runId(request.repo.toUpperCase(), sha)))
  expect(id).not.toBe(Effect.runSync(Hosted.runId("other/widgets", sha)))
  const attempts = await Promise.all([request, pull].map(event => runtime.runPromise(impl.start({ ...pushMatch, request: event }))))
  expect(attempts).toEqual([[id], [id]])
  expect(starts).toHaveLength(1)
  const run = starts[0]!
  expect(run).toMatchObject({ run: id, secrets: false, sha, flow: "ci" })
  expect(await plan(run)).toMatchObject({ _tag: "planned", jobs: hostedJobs(input) })
  const later = { ...request, sha: "e".repeat(40), delivery: uuid() }
  expect(await runtime.runPromise(impl.start({ ...pushMatch, request: later }))).toEqual([])
  expect(starts).toHaveLength(1)
  const refused = { _tag: "refused", reason: "invalid_plan" }
  expect(await plan({ ...run, secrets: true })).toEqual(refused)
  expect(await plan({ ...run, hosted: { ...run.hosted!, digest: "a".repeat(64) } })).toEqual(refused)
  expect(await plan(run, { perHour: 0, mayAct: () => true })).toEqual(refused)
  await runtime.runPromise(Store.forgetInstallation(REPOSITORY.id))
  expect(await runtime.runPromise(impl.start({ ...pushMatch, request: later }))).toEqual([])
  expect(await plan(run)).toEqual(refused)
})

test.each(["before acceptance", "after acceptance"])("preserves quota and the original intent on a lost RPC %s", async (failure) => {
  const { request, pull, impl, settings, remember, sha } = await fixture()
  await remember()
  const match = await runtime.runPromise(impl.match({ request }))
  const id = Effect.runSync(Hosted.runId(request.repo, sha))
  const deliveries: Array<RepoFlow.RunRequest> = []
  const accepted = new Map<string, RepoFlow.RunRequest>()
  const dispatch = Dispatch.steps({
    ...settings,
    start: (_flow, intent) => Effect.suspend(() => {
      const payload = Schema.decodeUnknownSync(RepoFlow.RunRequest)(intent.payload)
      deliveries.push(payload)
      if (deliveries.length > 1 || failure === "after acceptance") {
        if (!accepted.has(intent.executionId)) accepted.set(intent.executionId, payload)
      }
      return deliveries.length === 1 ? Effect.fail(new Error("no response")) : Effect.void
    }),
  })
  const rows = () => runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, sql =>
    sql`SELECT r.execution, NOT p.delivered AS pending
      FROM runs r LEFT JOIN hosted_ci_pending p USING (execution) WHERE r.repo_id = ${REPOSITORY.id}`))
  const attempt = await runtime.runPromise(Effect.result(dispatch.start({ ...match, request })))
  expect(attempt._tag).toBe("Failure")
  expect(await rows()).toEqual([{ execution: id, pending: true }])
  expect(accepted.size).toBe(failure === "after acceptance" ? 1 : 0)
  const later = { ...request, sha: "d".repeat(40), delivery: uuid() }
  expect(await runtime.runPromise(dispatch.start({ ...match, request: later }))).toEqual([])
  expect(deliveries).toHaveLength(1)
  // The other delivery has a different event, ref and current default-branch digest.
  const changed = { ...match, hosted: { installationId: INSTALLATION_ID, digest: "f".repeat(64) } }
  expect(await runtime.runPromise(dispatch.start({ ...changed, request: pull }))).toEqual([id])
  expect(await runtime.runPromise(dispatch.start({ ...match, request }))).toEqual([id])
  expect(deliveries).toEqual([accepted.get(id), accepted.get(id)])
  expect(deliveries[0]).toMatchObject({ event: "push", ref: request.ref, hosted: match.hosted, secrets: false })
  expect(accepted.size).toBe(1)
  expect(await rows()).toEqual([{ execution: id, pending: false }])
})

test("the durable hosted owner keeps four unacknowledged starts recoverable beyond dispatch expiry", async () => {
  const { request, impl, settings, remember } = await fixture()
  await remember()
  const matched = await runtime.runPromise(impl.match({ request }))
  const deliveries = Array.from({ length: 5 }, (_, i) => ({
    ...matched, request: { ...request, delivery: uuid(), sha: String(i + 1).repeat(40) },
  }))
  let outage = true
  const accepted = new Set<string>()
  const dispatch = Dispatch.steps({
    ...settings, hosted: { ...settings.hosted, perHour: 4 },
    start: (_flow, { executionId }) => Effect.suspend(() => {
      if (outage) return Effect.fail(new Error("execution host offline"))
      accepted.add(executionId)
      return Effect.void
    }),
  })
  const owners = deliveries.slice(0, 4)
  for (const owner of owners) {
    expect((await runtime.runPromise(Effect.result(dispatch.start(owner))))._tag).toBe("Failure")
  }
  expect(accepted.size).toBe(0)
  const elapsedMs = 2 * 60 * 60 * 1000
  expect(RetryPolicy.nextDelay(Dispatch.Start.retryPolicy!, 40, { elapsedMs })).toEqual(Option.none())
  expect(RetryPolicy.nextDelay(Dispatch.StartHosted.retryPolicy!, 40, { elapsedMs })).toEqual(Option.some(300_000))
  await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, sql =>
    sql`UPDATE runs SET created_at = now() - interval '2 hours'`))
  outage = false
  // No replayed GitHub webhook is needed. The original durable owners retry.
  expect(await runtime.runPromise(dispatch.start(deliveries[4]!))).toEqual([])
  for (const owner of owners) expect(await runtime.runPromise(dispatch.start(owner))).toHaveLength(1)
  expect(accepted.size).toBe(4)
  expect(await runtime.runPromise(dispatch.start(deliveries[4]!))).toEqual([])
  await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, sql =>
    sql`UPDATE runs SET status = 'done' WHERE execution IN (SELECT execution FROM hosted_ci_pending WHERE delivered)`))
  expect(await runtime.runPromise(dispatch.start(deliveries[4]!))).toHaveLength(1)
  expect(accepted.size).toBe(5)
})

test.each(["installation", "policy"])("revoked %s fences pending starts before releasing only unstarted slots", async (revoked) => {
  const { request, impl, settings, remember } = await fixture()
  await remember()
  const matched = await runtime.runPromise(impl.match({ request }))
  const owners = Array.from({ length: 4 }, (_, index) => ({
    ...matched, request: { ...request, sha: String(index + 1).repeat(40), delivery: uuid() },
  }))
  const ids = owners.map(owner => Effect.runSync(Hosted.runId(request.repo, owner.request.sha)))
  const query = <A>(f: (sql: SqlClient.SqlClient) => Effect.Effect<A, unknown>) =>
    runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, f))
  // Minimal engine projection on this test's private Postgres schema.
  await query(sql => sql`CREATE TABLE IF NOT EXISTS flows_runs (run_id text PRIMARY KEY, status text NOT NULL)`)
  await query(sql => sql`INSERT INTO flows_runs VALUES (${ids[0]}, 'running') ON CONFLICT DO NOTHING`)
  let allowed = true
  let reachable = false
  const fenced = new Set<string>()
  const dispatch = Dispatch.steps({
    ...settings, hosted: { perHour: 4, mayAct: () => allowed },
    start: () => Effect.fail(new Error("lost start acknowledgement")),
    cancelHosted: (id) => Effect.gen(function* () {
      if (!reachable) return yield* Effect.fail(new Error("receiver unavailable"))
      fenced.add(id)
      yield* RepoRuns.settle(id, settings.database)
    }),
  })
  for (const owner of owners) expect((await runtime.runPromise(Effect.result(dispatch.start(owner))))._tag).toBe("Failure")
  if (revoked === "installation") await runtime.runPromise(Store.forgetInstallation(REPOSITORY.id))
  else allowed = false
  expect((await runtime.runPromise(Effect.result(dispatch.start(owners[0]!))))._tag).toBe("Failure")
  const states = () => query(sql => sql`SELECT execution, status FROM runs ORDER BY execution`)
  expect((await states()).filter(row => row.status === "working")).toHaveLength(4)
  reachable = true
  for (const owner of owners) expect(await runtime.runPromise(dispatch.start(owner))).toEqual([])
  expect(fenced).toEqual(new Set(ids))
  expect((await states()).filter(row => row.status === "working")).toEqual([{ execution: ids[0], status: "working" }])
  expect((await states()).filter(row => row.status === "stopped")).toHaveLength(3)
  // Stopped launches still count toward the installation's hourly allowance.
  await remember()
  allowed = true
  const fresh = { ...matched, request: { ...request, delivery: uuid(), sha: "a".repeat(40) } }
  expect(await runtime.runPromise(dispatch.start(fresh))).toEqual([])
  const restored = Dispatch.steps({ ...settings, hosted: { perHour: 5, mayAct: () => true } })
  expect(await runtime.runPromise(restored.start(fresh))).toHaveLength(1)
})

test("limits concurrent and hourly starts across repositories of one installation", async () => {
  const { request, impl, settings, remember, starts } = await fixture()
  await remember()
  const matched = await runtime.runPromise(impl.match({ request }))
  const dispatch = Dispatch.steps({ ...settings, hosted: { perHour: 5, mayAct: () => true } })
  const start = async (repo: string, installationId = INSTALLATION_ID) => {
    await runtime.runPromise(Store.rememberInstallation("github/" + repo, installationId))
    return runtime.runPromise(dispatch.start({
      ...matched, hosted: { installationId, digest: matched.hosted!.digest },
      request: { ...request, delivery: uuid(), repo, installationId },
    }))
  }
  const attempts = await Promise.all(Array.from({ length: 7 }, (_, i) => start("acme/repo" + i)))
  expect(attempts.flat()).toHaveLength(4)
  expect(starts).toHaveLength(4)
  expect(await start("someone/else", INSTALLATION_ID + 1)).toHaveLength(1)
  await runtime.runPromise(Store.forgetInstallation("github/" + starts[0]!.repo))
  await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, sql =>
    sql`UPDATE runs SET status = 'done' WHERE repo_id LIKE 'github/acme/%'`))
  expect(await start("acme/fifth")).toHaveLength(1)
  expect(await start("acme/sixth")).toEqual([])
  await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, sql =>
    sql`UPDATE runs SET created_at = now() - interval '2 hours'`))
  expect(await start("acme/sixth")).toHaveLength(1)
  const retained = await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, sql =>
    sql`SELECT execution FROM hosted_ci_pending WHERE installation_id = ${INSTALLATION_ID}`))
  expect(retained).toHaveLength(2)
})

test("commits the delivery claim before contacting the execution host", async () => {
  const { request, settings, impl, remember } = await fixture()
  await remember()
  const matched = await runtime.runPromise(impl.match({ request }))
  const dispatch = Dispatch.steps({
    ...settings,
    start: (_flow, intent) => Effect.promise(async () => {
      // A separate connection can lock this row even while the RPC is in flight.
      const claim = await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, sql =>
        sql`SELECT claimed_by, delivered FROM hosted_ci_pending
          WHERE execution = ${intent.executionId} FOR UPDATE NOWAIT`))
      expect(claim).toEqual([{ claimed_by: request.delivery, delivered: false }])
    }),
  })
  expect(await runtime.runPromise(dispatch.start({ ...matched, request }))).toHaveLength(1)
})

test("an event cannot replace the reviewed workflow and even reviewed jobs cannot select a named machine", async () => {
  const { github, impl, request, remember, starts, plan } = await fixture()
  await remember()
  const path = ".smithers/workflows/ci.ts"
  const altered = { ...files, [path]: files[path]!.replace("steps:", 'machine: "gate", steps:') }
  const branch = { ...request, sha: github.push("feature", altered), branch: "feature", ref: "refs/heads/feature" }
  const matched = await runtime.runPromise(impl.match({ request: branch }))
  await runtime.runPromise(impl.start({ ...matched, request: branch }))
  const run = starts[0]!
  const refused = { _tag: "refused", reason: "invalid_plan" }
  expect(await plan(run)).toEqual(refused)
  expect(await plan({ ...run, hosted: { installationId: INSTALLATION_ID, digest: Effect.runSync(Hosted.digest(altered[path])) } })).toEqual(refused)
})

test("only stock commands for a complete partition cross the hosted boundary", () => {
  expect(Hosted.permitted([])).toBe(false)
  for (const manager of ["yarn@4.6.0", "yarn@1.22.22", "pnpm@10.2.0", "bun@1.3.0", "npm@11.0.0"]) {
    const packageJson = JSON.stringify({ packageManager: manager, scripts: { test: "true", build: "true" } })
    expect(Hosted.permitted(hostedJobs({ ...input, files: [], packageJson }))).toBe(true)
  }
  const workspace = hostedJobs({ workspace: true, files: [], packageJson: undefined })
  expect(Hosted.permitted(workspace)).toBe(true)
  expect(Hosted.permitted([...workspace].reverse())).toBe(false)
  const jobs = hostedJobs(input)
  const first = jobs[0]!
  expect(Hosted.permitted([first, first])).toBe(false)
  expect(Hosted.permitted(Array(5).fill(first))).toBe(false)
  const [install, check] = first.steps
  const bad: Array<CiJob.Job> = [
    { ...first, needs: [] }, { ...first, machine: "gate" }, { ...first, steps: [] },
    { ...first, steps: [install!, { ...check!, timeoutSeconds: 10 }] },
    { ...first, steps: [install!, { ...check!, name: "extra" }] },
    { ...first, steps: [{ ...install!, name: "fake" }, check!] },
    { ...first, steps: [install!, { ...check!, run: check!.run + "; deploy" }] },
    { ...first, steps: [{ ...install!, run: "CI=true npm install; echo 1" }, check!] },
  ]
  for (const change of bad) {
    expect(Hosted.permitted([change])).toBe(false)
    expect(Hosted.permitted([jobs[1]!, change])).toBe(false)
  }
  expect(Hosted.permitted(Array(9).fill(first))).toBe(false)
})
