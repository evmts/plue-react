import { Effect, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { question, REPO_PROMPT } from "../src/repoAdvice.ts"
import { ChangesetConflictError, HubTransportError } from "../src/protocol/Errors.ts"
import { RepositorySourceStatus } from "../src/protocol/RepositorySource.ts"
import {
  type Changeset,
  type Sandbox,
  TerminalClientMessage,
  TerminalServerMessage,
  type User,
} from "../src/protocol/Schemas.ts"
import {
  CODE_MODE_SDK_CATALOG,
  handleCodeModeMcp,
  type JsonRpcRequest,
  type SandboxTerminalBridge,
  searchCatalog,
} from "../worker/CodeModeMcp.ts"
import { emptyLease } from "../worker/DriverLease.ts"
import { HubCore, type HubStore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { repositoryAdmission } from "../worker/RepositoryAdmission.ts"

// Isolated checks of the sandbox hub: its in-memory store, the paths HubCore takes when a
// store offers no indexed queries, and the small protocol surfaces around it. Nothing here
// touches a network, a disk or a process.

const person = (login: string, role: User["role"] = "user"): User => ({ id: "gh:" + login, login, avatarUrl: "", role })
const [ada, ben, mia] = [person("ada"), person("ben"), person("mia", "maintainer")]
const at = 1_800_000_000_000

const record = (id: string, overrides: Partial<Sandbox> = {}): Sandbox => ({
  id, kind: "empty", repo: null, branch: "scratch", isMain: false, parentSandboxId: null,
  ownerId: ada.id, ownerLogin: ada.login, status: "ready", headCommit: null, commits: [], lease: emptyLease(),
  createdAt: at, updatedAt: at, ...overrides,
})
const hosted = (repo: string): Partial<Sandbox> => ({ kind: "repo", repo: { org: "acme", repo, defaultBranch: "main" }, branch: "topic" })
const changeset = (id: string, overrides: Partial<Changeset> = {}): Changeset => ({
  id, repo: { org: "acme", repo: "app", defaultBranch: "main" }, sandboxId: "sb-1", branch: "topic", baseBranch: "main",
  parentChangesetId: null, title: id, status: "open", commits: [], authorId: ada.id, authorLogin: ada.login,
  stackIndex: 0, createdAt: 1, mergedAt: null, ...overrides,
})

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const failure = async <A, E>(effect: Effect.Effect<A, E>): Promise<E> => {
  const result = await Effect.runPromise(Effect.result(effect))
  if (!Result.isFailure(result)) throw new Error("Expected the operation to be refused")
  return result.failure
}
// The fields of a typed failure a caller can act on.
const facts = (error: unknown): Record<string, unknown> => {
  if (typeof error !== "object" || error === null) throw new Error("Expected a typed failure")
  const fields: Record<string, unknown> = {}
  for (const key of ["_tag", "code", "status", "message", "metric", "current", "limit", "sandboxId", "changesetId"]) {
    const value: unknown = Reflect.get(error, key)
    if (value !== undefined) fields[key] = value
  }
  return fields
}
const refusal = async <A, E>(effect: Effect.Effect<A, E>) => facts(await failure(effect))

// A store with only the required operations, so HubCore must scan instead of asking for an index.
const scanOnly = (store: HubStore): HubStore => ({
  listSandboxes: store.listSandboxes, getSandbox: store.getSandbox, saveSandbox: store.saveSandbox,
  insertSandboxIfAbsent: store.insertSandboxIfAbsent, modifySandbox: store.modifySandbox,
  listChangesets: store.listChangesets, getChangeset: store.getChangeset, saveChangeset: store.saveChangeset,
  compareAndSwapChangeset: store.compareAndSwapChangeset, reconcileMerge: store.reconcileMerge,
  journal: store.journal, getUsage: store.getUsage, saveUsage: store.saveUsage,
})
const stores: ReadonlyArray<readonly [string, (store: HubStore) => HubStore]> = [["indexed", store => store], ["scanned", scanOnly]]
const ids = (sandboxes: ReadonlyArray<Sandbox>) => sandboxes.map(sandbox => sandbox.id)

describe("memory hub store", () => {
  // 1
  it("keeps the first record under an ID and moves a journal key only from the value its writer expected", async () => {
    const store = makeMemoryHubStore()
    const first = record("main-acme-app")
    const late = record("main-acme-app", { ownerId: ben.id, ownerLogin: ben.login })
    expect(await run(store.insertSandboxIfAbsent(first))).toBe(first)
    expect(await run(store.insertSandboxIfAbsent(late))).toBe(first)
    expect(await run(store.getSandbox("main-acme-app"))).toBe(first)
    expect(await run(store.getSandbox("main-acme-other"))).toBeNull()

    const { journal } = store
    expect(await run(journal.get("receipt"))).toBeNull()
    expect(await run(journal.compareAndSwap("receipt", "ghost", "a"))).toBe(false)
    expect(await run(journal.get("receipt"))).toBeNull()
    expect(await run(journal.compareAndSwap("receipt", null, "a"))).toBe(true)
    expect(await run(journal.compareAndSwap("receipt", null, "b"))).toBe(false)
    expect(await run(journal.compareAndSwap("receipt", "a", "b"))).toBe(true)
    expect(await run(journal.get("receipt"))).toBe("b")
    // An empty string is a stored value, not an absent key.
    await run(journal.put("empty", ""))
    expect(await run(journal.compareAndSwap("empty", null, "x"))).toBe(false)
    expect(await run(journal.compareAndSwap("empty", "", "x"))).toBe(true)
    expect(await run(journal.get("empty"))).toBe("x")
  })

  // 2
  it("reports a missing sandbox, passes a conflict through and turns any other failed update into a conflict that changes nothing", async () => {
    const store = makeMemoryHubStore()
    const original = record("sb-1")
    await run(store.saveSandbox(original))

    expect(await refusal(store.modifySandbox("sb-0", current => current))).toMatchObject({ _tag: "SandboxNotFoundError", sandboxId: "sb-0" })
    const conflict = new ChangesetConflictError({ message: "Stop request changed." })
    expect(await failure(store.modifySandbox("sb-1", () => { throw conflict }))).toBe(conflict)
    expect(await refusal(store.modifySandbox("sb-1", () => { throw new Error("disk full") })))
      .toEqual({ _tag: "ChangesetConflictError", message: "Sandbox changed." })
    expect(await run(store.getSandbox("sb-1"))).toBe(original)

    const renamed = await run(store.modifySandbox("sb-1", current => ({ ...current, branch: "renamed" })))
    expect(renamed.branch).toBe("renamed")
    expect(await run(store.getSandbox("sb-1"))).toBe(renamed)
  })

  // 3
  it("lists changesets by stack position, then age, then arrival, for one repository spelled in any case", async () => {
    const store = makeMemoryHubStore()
    const other = { org: "acme", repo: "other", defaultBranch: "main" }
    for (const entry of [
      changeset("cs-late", { createdAt: 9 }),
      changeset("cs-child", { stackIndex: 1, createdAt: 1 }),
      changeset("cs-early", { createdAt: 2 }),
      changeset("cs-tie", { createdAt: 2 }),
      changeset("cs-other", { repo: other, createdAt: 0 }),
      changeset("cs-shout", { repo: { org: "Acme", repo: "App", defaultBranch: "main" }, stackIndex: 2, createdAt: 0 }),
    ]) await run(store.saveChangeset(entry))
    const listed = async (key?: string) => (await run(store.listChangesets(key))).map(entry => entry.id)

    expect(await listed("acme/app")).toEqual(["cs-early", "cs-tie", "cs-late", "cs-child", "cs-shout"])
    expect(await listed("ACME/App")).toEqual(await listed("acme/app"))
    expect(await listed("acme/other")).toEqual(["cs-other"])
    expect(await listed("acme/none")).toEqual([])
    expect(await listed()).toEqual(["cs-other", "cs-early", "cs-tie", "cs-late", "cs-child", "cs-shout"])

    // Saving an ID again replaces the row; it is not a second changeset.
    await run(store.saveChangeset(changeset("cs-late", { createdAt: 1, title: "retitled" })))
    expect(await listed("acme/app")).toEqual(["cs-late", "cs-early", "cs-tie", "cs-child", "cs-shout"])
    expect((await run(store.getChangeset("cs-late")))?.title).toBe("retitled")
    expect(await run(store.getChangeset("cs-missing"))).toBeNull()
  })

  // 4
  it("swaps a changeset only from the row its writer read, and only while the named sandbox can still run", async () => {
    const store = makeMemoryHubStore()
    const draft = changeset("cs-1", { status: "capturing" })
    const open = changeset("cs-1", { status: "open" })
    expect(await run(store.compareAndSwapChangeset("cs-1", draft, open))).toBe(false)
    expect(await run(store.compareAndSwapChangeset("cs-1", null, draft))).toBe(true)
    expect(await run(store.compareAndSwapChangeset("cs-1", null, open))).toBe(false)
    // The expected row is compared by value, so a writer may hold its own copy.
    expect(await run(store.compareAndSwapChangeset("cs-1", { ...draft, commits: [] }, open))).toBe(true)
    expect(await run(store.compareAndSwapChangeset("cs-1", draft, changeset("cs-1", { status: "closed" })))).toBe(false)
    expect((await run(store.getChangeset("cs-1")))?.status).toBe("open")

    const next = changeset("cs-2")
    expect(await run(store.compareAndSwapChangeset("cs-2", null, next, "sb-absent"))).toBe(false)
    for (const status of ["stopping", "stopped", "recovery-required"] as const) {
      await run(store.saveSandbox(record("sb-1", { status })))
      expect([status, await run(store.compareAndSwapChangeset("cs-2", null, next, "sb-1"))]).toEqual([status, false])
    }
    expect(await run(store.getChangeset("cs-2"))).toBeNull()
    await run(store.saveSandbox(record("sb-1", { status: "sleeping" })))
    expect(await run(store.compareAndSwapChangeset("cs-2", null, next, "sb-1"))).toBe(true)
    expect(await run(store.getChangeset("cs-2"))).toBe(next)
  })
})

describe("hub core over an indexed and a scanned store", () => {
  // 5
  it("charges an owner for running, sleeping and stopping sandboxes of admitted repositories, and counts usage for its own day only", async () => {
    const store = makeMemoryHubStore()
    for (const sandbox of [
      record("sb-ready"),
      record("sb-sleeping", { status: "sleeping" }),
      record("sb-stopping", { status: "stopping" }),
      record("sb-stopped", { status: "stopped" }),
      record("sb-recovery", { status: "recovery-required" }),
      record("main-acme-app", { ...hosted("app"), branch: "main", isMain: true }),
      record("sb-fork", hosted("app")),
      record("sb-withdrawn", hosted("gone")),
      record("sb-ben", { ownerId: ben.id, ownerLogin: ben.login }),
    ]) await run(store.saveSandbox(sandbox))
    const admission = repositoryAdmission("acme/app")
    const today = new Date(at).toISOString().slice(0, 10)

    for (const [name, view] of stores) {
      const hub = new HubCore({ store: view(store), admission, now: () => at })
      await run(store.saveUsage(ada.id, { forksToday: 3, computeMinutesToday: 7, dayKey: today }))
      expect([name, await run(hub.quotaOf(ada))]).toEqual([name, {
        activeSandboxes: 4, maxSandboxes: 2, forksToday: 3, maxForksPerDay: 5,
        computeMinutesToday: 7, maxComputeMinutesPerDay: 120, unlimited: false,
      }])
      expect([name, await run(hub.quotaOf(ben))]).toMatchObject([name, { activeSandboxes: 1, forksToday: 0, computeMinutesToday: 0 }])
      expect([name, await run(hub.quotaOf(mia))]).toMatchObject([name, { activeSandboxes: 0, unlimited: true }])
      // Yesterday's counters are not today's.
      await run(store.saveUsage(ada.id, { forksToday: 5, computeMinutesToday: 120, dayKey: "2026-01-01" }))
      expect([name, await run(hub.quotaOf(ada))]).toMatchObject([name, { activeSandboxes: 4, forksToday: 0, computeMinutesToday: 0 }])
    }
  })

  // 6
  it("returns a person to their own live scratch sandbox by scanning, never to a cloud fork or one that is stopping", async () => {
    const store = makeMemoryHubStore()
    await run(store.saveSandbox(record("cloud-1")))
    const hub = new HubCore({ store: scanOnly(store), now: () => at })

    const first = await run(hub.openSandbox(ada, { kind: "empty" }))
    expect(first).toMatchObject({ kind: "empty", branch: "scratch", status: "ready", ownerId: ada.id, repo: null, isMain: false })
    expect(first.id).toMatch(/^sb-[0-9a-f]{8}$/)
    expect((await run(hub.openSandbox(ada, { kind: "empty" }))).id).toBe(first.id)
    expect((await run(hub.openSandbox(ben, { kind: "empty" }))).id).not.toBe(first.id)

    // A stop in flight is not returned to, and it still holds its owner's second slot.
    await run(store.saveSandbox({ ...first, status: "stopping" }))
    expect(await refusal(hub.openSandbox(ada, { kind: "empty" }))).toEqual({
      _tag: "QuotaExceededError", metric: "activeSandboxes", current: 2, limit: 2,
      message: "Non-maintainer sandbox limit reached (2/2). Stop an existing sandbox to open another.",
    })
    await run(store.saveSandbox({ ...first, status: "stopped" }))
    const second = await run(hub.openSandbox(ada, { kind: "empty" }))
    expect([second.id === first.id, second.id.startsWith("cloud-")]).toEqual([false, false])
    expect((await run(hub.openSandbox(ada, { kind: "empty" }))).id).toBe(second.id)
  })

  // 7
  it("refuses new sandboxes at the global limit for everyone, exempting shared main and freeing a slot the moment a stop begins", async () => {
    for (const [name, view] of stores) {
      const store = makeMemoryHubStore()
      const hub = new HubCore({
        store: view(store), admission: repositoryAdmission("acme/app"), now: () => at,
        limits: { maxSandboxes: 10, maxForksPerDay: 10, maxComputeMinutesPerDay: 120, maxGlobalActiveSandboxes: 2 },
      })
      const full = {
        _tag: "HubTransportError", code: "sandbox_capacity_reached", status: 503,
        message: "Sandbox capacity is temporarily full. Stop an active sandbox or try again shortly.",
      }
      const mine = await run(hub.openSandbox(ada, { kind: "empty" }))
      await run(hub.openSandbox(ben, { kind: "empty" }))
      expect([name, await refusal(hub.openSandbox(person("cy"), { kind: "empty" }))]).toEqual([name, full])
      expect([name, await refusal(hub.openSandbox(mia, { kind: "empty" }))]).toEqual([name, full])
      expect([name, await refusal(hub.forkSandbox(ada, { sourceSandboxId: mine.id }))]).toEqual([name, full])

      const main = await run(hub.openSandbox(mia, { kind: "repo", org: "acme", repo: "app" }))
      expect([name, main.id, main.isMain]).toEqual([name, "main-acme-app", true])
      expect([name, await refusal(hub.openSandbox(mia, { kind: "repo", org: "acme", repo: "app", branch: "topic" }))]).toEqual([name, full])

      await run(store.saveSandbox({ ...mine, status: "stopping" }))
      expect([name, (await run(hub.openSandbox(person("cy"), { kind: "empty" }))).status]).toEqual([name, "ready"])
    }
  })

  // 8
  it("lists shared main first and the rest newest first, hiding other people's scratch work, cloud forks and withdrawn repositories", async () => {
    const store = makeMemoryHubStore()
    const theirs = { ownerId: ben.id, ownerLogin: ben.login }
    for (const sandbox of [
      record("main-acme-app", { ...hosted("app"), branch: "main", isMain: true, updatedAt: 10 }),
      record("sb-fork-old", { ...hosted("app"), updatedAt: 20 }),
      record("sb-fork-new", { ...hosted("app"), ...theirs, updatedAt: 30 }),
      record("sb-ada", { updatedAt: 40 }),
      record("sb-ben", { ...theirs, updatedAt: 50 }),
      record("cloud-ben", { ...hosted("app"), ...theirs, updatedAt: 60 }),
      record("sb-withdrawn", { ...hosted("gone"), updatedAt: 70 }),
      record("sb-stopped", { status: "stopped", updatedAt: 80 }),
    ]) await run(store.saveSandbox(sandbox))

    for (const [name, view] of stores) {
      const hub = new HubCore({ store: view(store), admission: repositoryAdmission("acme/app"), now: () => at })
      const listed = async (who: User, filter?: Parameters<HubCore["listSandboxes"]>[1]) => [name, ids(await run(hub.listSandboxes(who, filter)))]
      expect(await listed(ada)).toEqual([name, ["main-acme-app", "sb-ada", "sb-fork-new", "sb-fork-old"]])
      expect(await listed(ben)).toEqual([name, ["main-acme-app", "cloud-ben", "sb-ben", "sb-fork-new", "sb-fork-old"]])
      // A maintainer sees everyone's scratch work but still not another person's cloud fork.
      expect(await listed(mia)).toEqual([name, ["main-acme-app", "sb-ben", "sb-ada", "sb-fork-new", "sb-fork-old"]])
      expect(await listed(ada, { kind: "empty" })).toEqual([name, ["sb-ada"]])
      expect(await listed(ada, { kind: "repo" })).toEqual([name, ["main-acme-app", "sb-fork-new", "sb-fork-old"]])
      expect(await listed(ada, { org: " ACME ", repo: "App.git" })).toEqual([name, ["main-acme-app", "sb-fork-new", "sb-fork-old"]])
      expect(await listed(ben, { org: "acme", repo: "app" })).toEqual([name, ["main-acme-app", "cloud-ben", "sb-fork-new", "sb-fork-old"]])
      expect(await listed(ada, { org: "acme", repo: "app", kind: "empty" })).toEqual([name, []])
      expect(await listed(ada, { org: "acme", repo: "gone" })).toEqual([name, []])
      // Half a repository is no filter at all.
      expect(await listed(ada, { org: "acme" })).toEqual(await listed(ada))
    }
  })
})

describe("hub core", () => {
  // 9
  it("names a fork with the requested branch made safe, or after its owner when none is given", async () => {
    const hub = new HubCore({ store: makeMemoryHubStore() })
    const source = await run(hub.openSandbox(mia, { kind: "empty" }))
    const named: ReadonlyArray<readonly [string, string]> = [
      ["feature/login", "feature/login"],
      ["v1.2_x/y-z", "v1.2_x/y-z"],
      ["  spaced name  ", "spaced-name"],
      ["a!!b??c", "a-b-c"],
      ["--lead-and-trail--", "lead-and-trail"],
      ["été", "t"],
      ["/", "/"],
      ["!!!", "fork"],
      ["", "fork"],
    ]
    for (const [requested, branch] of named) {
      const fork = await run(hub.forkSandbox(mia, { sourceSandboxId: source.id, branch: requested }))
      expect([requested, fork.branch]).toEqual([requested, branch])
      expect(fork).toMatchObject({ kind: "empty", isMain: false, parentSandboxId: source.id, ownerId: mia.id, status: "ready" })
    }
    expect((await run(hub.forkSandbox(mia, { sourceSandboxId: source.id }))).branch).toMatch(/^mia\/[0-9a-f]{8}$/)
    const spaced = person("Ada L", "maintainer")
    expect((await run(hub.forkSandbox(spaced, { sourceSandboxId: source.id }))).branch).toMatch(/^Ada-L\/[0-9a-f]{8}$/)
  })

  // 10
  it("refuses a changeset from scratch work, from shared main and wherever storage cannot verify it, and stores nothing", async () => {
    const store = makeMemoryHubStore()
    const hub = new HubCore({ store, admission: repositoryAdmission("acme/app") })
    const scratch = await run(hub.openSandbox(ada, { kind: "empty" }))
    const main = await run(hub.openSandbox(mia, { kind: "repo", org: "acme", repo: "app" }))
    const fork = await run(hub.forkSandbox(ada, { sourceSandboxId: main.id, branch: "topic" }))
    const create = (who: User, sandboxId: string) => refusal(hub.createChangeset(who, { sandboxId, title: "Change" }))

    expect(await create(ada, scratch.id)).toEqual({
      _tag: "ChangesetConflictError",
      message: "Empty scratch sandboxes do not belong to a repository. Open a repo sandbox to create a changeset.",
    })
    expect(await create(mia, main.id)).toEqual({
      _tag: "ChangesetConflictError",
      message: "Commits in the main sandbox land directly on main; fork a sandbox to create a stacked changeset.",
    })
    expect(await create(ada, main.id)).toMatchObject({ _tag: "ForbiddenError", code: "main_maintainer_only" })
    expect(await create(ben, fork.id)).toMatchObject({ _tag: "ForbiddenError", code: "sandbox_read_only" })
    expect(await create(ada, fork.id)).toEqual({ _tag: "ChangesetConflictError", message: "Verified changeset storage is unavailable." })
    expect(await create(ada, "sb-missing")).toMatchObject({ _tag: "SandboxNotFoundError", sandboxId: "sb-missing" })
    expect(await run(store.listChangesets())).toEqual([])
  })

  // 11
  it("asks who is merging before what: an agent, a non-maintainer, an unknown changeset, a withdrawn repository, then an unverified snapshot", async () => {
    const store = makeMemoryHubStore()
    const hub = new HubCore({ store, admission: repositoryAdmission("acme/app") })
    const unverified = changeset("cs-1")
    await run(store.saveChangeset(unverified))
    await run(store.saveChangeset(changeset("cs-2", { repo: { org: "acme", repo: "gone", defaultBranch: "main" } })))

    for (const id of ["cs-1", "cs-2", "cs-missing"]) {
      expect(await refusal(hub.mergeChangeset(mia, id))).toEqual({ _tag: "ForbiddenError", code: "person_required", message: "A person must merge this changeset." })
      expect(await refusal(hub.mergeChangeset(mia, id, "agent"))).toMatchObject({ code: "person_required" })
      expect(await refusal(hub.mergeChangeset(ada, id, "person")))
        .toEqual({ _tag: "ForbiddenError", code: "maintainer_required", message: "Only maintainers can merge changesets into main." })
    }
    expect(await refusal(hub.mergeChangeset(mia, "cs-missing", "person"))).toMatchObject({ _tag: "ChangesetNotFoundError", changesetId: "cs-missing" })
    expect(await refusal(hub.mergeChangeset(mia, "cs-2", "person"))).toEqual({ _tag: "ForbiddenError", code: "repository_not_added", message: "Repository not added." })
    expect(await refusal(hub.mergeChangeset(mia, "cs-1", "person"))).toEqual({ _tag: "ChangesetConflictError", message: "Changeset has no verified storage snapshot." })
    expect(await run(store.getChangeset("cs-1"))).toBe(unverified)
  })

  // 12
  it("opens one shared main per repository however it is spelled and one sandbox per named branch", async () => {
    const hub = new HubCore({ store: makeMemoryHubStore(), admission: repositoryAdmission("acme/app") })
    const open = (who: User, org: string, repo: string, branch?: string) =>
      hub.openSandbox(who, { kind: "repo", org, repo, ...(branch === undefined ? {} : { branch }) })

    const main = await run(open(ada, " ACME ", "App.git"))
    expect(main).toMatchObject({
      id: "main-acme-app", kind: "repo", isMain: true, branch: "main", parentSandboxId: null,
      repo: { org: "acme", repo: "app", defaultBranch: "main" }, ownerLogin: "ada", status: "ready",
    })
    for (const again of [await run(open(ben, "acme", "app")), await run(open(ben, "Acme", "APP", "main")), await run(open(mia, "acme", "app", "  main  "))]) {
      expect([again.id, again.ownerLogin]).toEqual(["main-acme-app", "ada"])
    }
    // Looking at main is free; a branch of one's own is a sandbox of one's own.
    expect((await run(hub.quotaOf(ada))).activeSandboxes).toBe(0)
    const topic = await run(open(ada, "acme", "app", " topic "))
    expect(topic).toMatchObject({ isMain: false, branch: "topic", ownerId: ada.id, parentSandboxId: null })
    expect(topic.id).toMatch(/^sb-[0-9a-f]{8}$/)
    expect((await run(open(ada, "ACME", "app.git", "topic"))).id).toBe(topic.id)
    expect((await run(open(ada, "acme", "app", "other"))).id).not.toBe(topic.id)
    expect((await run(hub.quotaOf(ada))).activeSandboxes).toBe(2)

    expect(await refusal(open(ada, "acme", "  "))).toEqual({ _tag: "ForbiddenError", code: "invalid_repo", message: "Repository org and name are required." })
    expect(await refusal(open(ada, "", "app"))).toMatchObject({ code: "invalid_repo" })
    expect(await refusal(open(ada, "acme", "unlisted"))).toMatchObject({ _tag: "ForbiddenError", code: "repository_not_added" })
  })

  // 13
  it("records nothing and spends nothing when storage cannot prepare a repository or a fork", async () => {
    const store = makeMemoryHubStore()
    const down = new HubTransportError({ status: 503, code: "storage_unavailable", message: "Storage is unavailable." })
    const hub = new HubCore({
      store, admission: repositoryAdmission("acme/app,acme/second"),
      prepareRepository: (_user, _org, repo) => repo === "second" ? Effect.fail(down) : Effect.void,
      prepareFork: (_user, _source, fork) => fork.branch === "broken" ? Effect.fail(down) : Effect.void,
    })
    expect([hub.preparesForks, new HubCore({ store }).preparesForks]).toEqual([true, false])

    expect(await failure(hub.openSandbox(ada, { kind: "repo", org: "acme", repo: "second" }))).toBe(down)
    expect(await run(store.getSandbox("main-acme-second"))).toBeNull()
    const main = await run(hub.openSandbox(ada, { kind: "repo", org: "acme", repo: "app" }))

    expect(await failure(hub.forkSandbox(ada, { sourceSandboxId: main.id, branch: "broken" }))).toBe(down)
    expect(ids(await run(store.listSandboxes()))).toEqual([main.id])
    expect(await run(hub.quotaOf(ada))).toMatchObject({ activeSandboxes: 0, forksToday: 0 })

    const fork = await run(hub.forkSandbox(ada, { sourceSandboxId: main.id, branch: "fine" }))
    expect(ids(await run(store.listSandboxes()))).toEqual([main.id, fork.id])
    expect(await run(hub.quotaOf(ada))).toMatchObject({ activeSandboxes: 1, forksToday: 1 })
  })

  // 14
  it("accepts a commit receipt only on a running sandbox the caller drives, and on shared main only with storage to verify it", async () => {
    let clock = at
    const store = makeMemoryHubStore()
    const hub = new HubCore({ store, admission: repositoryAdmission("acme/app"), now: () => clock })
    const receipt = { sha: "a".repeat(40), message: "first", author: "", branch: "" }
    const main = await run(hub.openSandbox(mia, { kind: "repo", org: "acme", repo: "app" }))
    expect(await refusal(hub.recordCommit(ada, main.id, receipt))).toMatchObject({ _tag: "ForbiddenError", code: "main_maintainer_only" })
    expect(await refusal(hub.recordCommit(mia, main.id, receipt)))
      .toEqual({ _tag: "ChangesetConflictError", message: "Main commit receipts require verified storage." })
    expect((await run(store.getSandbox(main.id)))?.commits).toEqual([])

    const scratch = await run(hub.openSandbox(ada, { kind: "empty" }))
    clock = at + 5_000
    const recorded = await run(hub.recordCommit(ada, scratch.id, receipt))
    expect(recorded.commit).toEqual({ ...receipt, author: "ada", branch: "scratch", timestamp: at + 5_000 })
    expect([recorded.sandbox.headCommit, recorded.sandbox.commits, recorded.sandbox.updatedAt]).toEqual([recorded.commit, [recorded.commit], at + 5_000])

    await run(hub.requestStopSandbox(ada, scratch.id))
    const second = { ...receipt, sha: "b".repeat(40) }
    expect(await refusal(hub.recordCommit(ada, scratch.id, second)))
      .toEqual({ _tag: "HubTransportError", code: "sandbox_stopping", status: 409, message: "Sandbox is stopping. Retry Stop to finish." })
    await run(store.saveSandbox({ ...recorded.sandbox, status: "stopped" }))
    expect(await refusal(hub.recordCommit(ada, scratch.id, second))).toMatchObject({ code: "sandbox_stopped", status: 409 })
    expect((await run(store.getSandbox(scratch.id)))?.commits).toEqual([recorded.commit])
  })

  // 15
  it("lets only the owner read a sandbox that needs recovery when no storage authority is configured, and lists it to no one else", async () => {
    const store = makeMemoryHubStore()
    const hub = new HubCore({ store, now: () => at })
    await run(store.saveSandbox(record("sb-lost", { status: "recovery-required" })))
    await run(store.saveSandbox(record("sb-live", { updatedAt: at - 1 })))

    expect((await run(hub.getSandboxForUser(ada, "sb-lost"))).status).toBe("recovery-required")
    for (const other of [ben, mia]) {
      expect(await refusal(hub.getSandboxForUser(other, "sb-lost")))
        .toEqual({ _tag: "ForbiddenError", code: "sandbox_read_only", message: "Sandbox is unavailable." })
      expect(await refusal(hub.requestStopSandbox(other, "sb-lost"))).toMatchObject({ code: "sandbox_read_only", message: "Sandbox is unavailable." })
      expect(await refusal(hub.recordCommit(other, "sb-lost", { sha: "c".repeat(40), message: "x", author: "", branch: "" })))
        .toMatchObject({ code: "sandbox_read_only", message: "Sandbox is unavailable." })
    }
    expect(ids(await run(hub.listSandboxes(ada, { kind: "empty" })))).toEqual(["sb-lost", "sb-live"])
    expect(ids(await run(hub.listSandboxes(mia, { kind: "empty" })))).toEqual(["sb-live"])
    expect(ids(await run(hub.listSandboxes(ben)))).toEqual([])
    // It holds no quota, and its owner is told why it cannot run.
    expect((await run(hub.quotaOf(ada))).activeSandboxes).toBe(1)
    expect(await refusal(hub.forkSandbox(ada, { sourceSandboxId: "sb-lost" }))).toEqual({
      _tag: "HubTransportError", code: "sandbox_recovery_required", status: 409,
      message: "Recovery required. No container snapshot is available.",
    })
  })
})

describe("Code Mode protocol", () => {
  // 16
  it("documents each SDK method once under its own namespace and searches every field without regard to case", () => {
    const names = CODE_MODE_SDK_CATALOG.map(entry => entry.name)
    expect(new Set(names).size).toBe(names.length)
    for (const entry of CODE_MODE_SDK_CATALOG) {
      const parts = /^smithers\.([a-z]+)\.([A-Za-z]+)$/.exec(entry.name)
      expect([entry.name, parts?.[1]]).toEqual([entry.name, entry.category])
      expect(entry.signature.startsWith(entry.name + "(")).toBe(true)
      expect(entry.signature).toContain("): Promise<")
      expect(entry.description.trim()).toBe(entry.description)
      expect(entry.description.length).toBeGreaterThan(0)
    }
    const found = (query?: string) => searchCatalog(query).map(entry => entry.name)

    for (const everything of [undefined, "", "   ", "\t\n"]) expect(searchCatalog(everything)).toBe(CODE_MODE_SDK_CATALOG)
    expect(found("  FORK ")).toEqual(["smithers.sandboxes.fork", "smithers.ci.check", "smithers.changesets.create"])
    expect(found("terminal")).toEqual(["smithers.terminal.exec", "smithers.terminal.send", "smithers.terminal.screen"])
    // Only signatures mention the digest field.
    expect(found("sha256")).toEqual(["smithers.citc.putBlob", "smithers.citc.commit"])
    expect(found("smithers.hub.whoami")).toEqual(["smithers.hub.whoami"])
    expect(found("no such method")).toEqual([])
    // Merging is a person's act: it is neither documented nor discoverable.
    expect(found("merge")).toEqual([])
  })

  // 17
  it("answers the protocol handshake, echoes any request ID and names what it does not know", async () => {
    const offline = () => Effect.fail(new Error("This fixture has no terminal."))
    const terminal: SandboxTerminalBridge = { exec: offline, screen: offline, send: offline }
    const hub = new HubCore({ store: makeMemoryHubStore() })
    const rpc = (request: JsonRpcRequest) => Effect.runPromise(handleCodeModeMcp(hub, terminal, ada, request))
    const call = (id: number, name: string, args?: Record<string, unknown>) =>
      rpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name, ...(args === undefined ? {} : { arguments: args }) } })

    expect(await rpc({ jsonrpc: "2.0", id: 7, method: "initialize" })).toEqual({
      jsonrpc: "2.0", id: 7,
      result: { protocolVersion: "2025-03-26", serverInfo: { name: "smithers-code-mode", version: "0.1.0" }, capabilities: { tools: {} } },
    })
    expect(await rpc({ jsonrpc: "2.0", method: "ping" })).toEqual({ jsonrpc: "2.0", id: null, result: {} })
    expect(await rpc({ jsonrpc: "2.0", id: 0, method: "ping" })).toEqual({ jsonrpc: "2.0", id: 0, result: {} })
    expect(await rpc({ jsonrpc: "2.0", id: "n-1", method: "notifications/initialized" })).toEqual({ jsonrpc: "2.0", id: "n-1", result: {} })
    expect(await rpc({ jsonrpc: "2.0", id: "x", method: "resources/list" }))
      .toEqual({ jsonrpc: "2.0", id: "x", error: { code: -32601, message: "Method not found: resources/list" } })

    expect(await call(1, "smithers_merge")).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Unknown tool: smithers_merge" } })
    expect(await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call" })).toEqual({ jsonrpc: "2.0", id: 2, error: { code: -32602, message: "Unknown tool: " } })
    // Hosted CI is a tool only on a host that can run it.
    expect(await call(3, "smithers_ci", { sandboxId: "cloud-1", requestId: "r" }))
      .toEqual({ jsonrpc: "2.0", id: 3, error: { code: -32602, message: "Unknown tool: smithers_ci" } })

    for (const code of [undefined, "", "  \n\t", 42]) {
      expect(await call(4, "smithers_execute", code === undefined ? {} : { code })).toEqual({
        jsonrpc: "2.0", id: 4,
        result: { isError: true, content: [{ type: "text", text: "Error: `code` must be a non-empty JavaScript string." }] },
      })
    }
    const everything = await call(5, "smithers_search", { query: 42 })
    const text = (everything.result as { readonly content: ReadonlyArray<{ readonly text: string }> }).content[0]?.text ?? ""
    const first = CODE_MODE_SDK_CATALOG[0]
    expect(text.split("\n\n")).toHaveLength(CODE_MODE_SDK_CATALOG.length)
    expect(text.split("\n\n")[0]).toBe("// [" + first?.category + "] " + first?.description + "\n" + first?.signature)
    expect(await call(6, "smithers_search", { query: "no such method" }))
      .toEqual({ jsonrpc: "2.0", id: 6, result: { content: [{ type: "text", text: "No matching SDK methods." }] } })
  })
})

describe("wire contracts", () => {
  // 18
  it("decodes every terminal frame a client or the hub may send and refuses a frame with a missing or mistyped field", () => {
    const fromClient = Schema.decodeUnknownSync(TerminalClientMessage)
    const fromHub = Schema.decodeUnknownSync(TerminalServerMessage)
    const lease = { driver: { type: "human", id: "gh:ada", label: "ada" }, viewers: [{ type: "agent", id: "bot", label: "bot" }], acquiredAt: 5 }
    const commit = { sha: "a".repeat(40), message: "m", author: "ada", branch: "topic", timestamp: 9 }

    const typed: ReadonlyArray<unknown> = [
      { type: "input", data: "ls\r" }, { type: "input", data: "" }, { type: "resize", cols: 80, rows: 24.5 },
      { type: "claim_driver" }, { type: "release_driver" }, { type: "ping", ts: 0 },
    ]
    for (const frame of typed) expect(fromClient(frame)).toEqual(frame)
    for (const frame of [
      { type: "input" }, { type: "input", data: 5 }, { type: "resize", cols: "80", rows: 24 }, { type: "resize", cols: 80 },
      { type: "ping" }, { type: "ping", ts: "1" }, { type: "explode" }, { data: "ls\r" }, "input", null, [],
    ]) expect(() => fromClient(frame), JSON.stringify(frame)).toThrow()

    const sent: ReadonlyArray<unknown> = [
      { type: "output", data: "ok\n" }, { type: "replay", data: "", cols: 120, rows: 36 },
      { type: "lease", lease, youAreDriver: true, canDrive: true },
      { type: "lease", lease: { driver: null, viewers: [], acquiredAt: null }, youAreDriver: false, canDrive: false },
      { type: "commit", sandboxId: "sb-1", commit }, { type: "status", status: "stopped" },
      { type: "status", status: "recovery-required", message: "Recovery required." },
      { type: "error", code: "not_driver", message: "Read-only." }, { type: "pong", ts: 3 },
    ]
    for (const frame of sent) expect(fromHub(frame)).toEqual(frame)
    for (const frame of [
      { type: "output" }, { type: "replay", data: "", cols: 120 }, { type: "lease", lease, youAreDriver: true },
      { type: "lease", lease: { ...lease, driver: { ...lease.driver, type: "robot" } }, youAreDriver: true, canDrive: true },
      { type: "commit", sandboxId: "sb-1", commit: { ...commit, timestamp: "now" } }, { type: "status", status: "paused" },
      { type: "error", code: "not_driver" }, { type: "pong" }, { type: "input", data: "ls\r" },
    ]) expect(() => fromHub(frame), JSON.stringify(frame)).toThrow()
  })

  // 19
  it("accepts a repository source status only in a known state with Boolean permissions", () => {
    const decode = Schema.decodeUnknownSync(RepositorySourceStatus)
    for (const state of ["unadded", "existing", "requested", "importing", "failed", "ready"]) {
      const status = { state, canAdd: state === "unadded", canResume: state === "failed" }
      expect(decode(status)).toEqual(status)
    }
    const failed = {
      state: "failed", canAdd: false, canResume: true, workspaceAvailable: false, requestId: "req-1",
      sourceCommitOid: "b".repeat(40), error: "rate_limited", retryable: true, retryAtMs: at,
    }
    expect(decode(failed)).toEqual(failed)
    for (const status of [
      { state: "deleted", canAdd: false, canResume: false }, { state: "ready", canAdd: "yes", canResume: false },
      { state: "ready", canAdd: true }, { canAdd: true, canResume: true }, { ...failed, retryAtMs: "soon" },
      { ...failed, retryable: 1 }, { ...failed, requestId: 7 }, "ready", null,
    ]) expect(() => decode(status), JSON.stringify(status)).toThrow()
  })

  // 20
  it("offers a repository prompt that asks for read-only advice, links only to smithers.sh and pastes as plain text", () => {
    expect(question).toBe("How could Smithers help this repo?")
    const lines = REPO_PROMPT.split("\n")
    expect(lines[0]).toBe(question)
    expect(lines.length).toBeGreaterThan(1)
    for (const line of lines) {
      expect(line.length).toBeGreaterThan(0)
      expect(line.trim()).toBe(line)
    }
    expect(REPO_PROMPT).toMatch(/^[\x20-\x7e\n]+$/)
    expect(lines[1]).toBe("Give read-only advice. Don't install anything, edit files, or upload repo contents.")
    expect(REPO_PROMPT).toContain("Don't guess costs or counts.")

    const links = REPO_PROMPT.match(/https?:\/\/[A-Za-z0-9./_-]+/g) ?? []
    expect(links.map(link => link.replace(/\.+$/, ""))).toEqual(["https://smithers.sh/llms.txt"])
    // Nothing in it is a command for a shell to run.
    expect(REPO_PROMPT).not.toMatch(/[`$|;&<>]|\bcurl\b|\bnpx?\b|\bsudo\b/)
  })
})
