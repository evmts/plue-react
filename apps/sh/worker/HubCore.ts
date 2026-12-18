import { Effect, Metric } from "effect"
import { reconcileChangesetMerge, type ReconcileChangesetMerge } from "./ChangesetReconciliation.ts"
import type { ChangesetOperations, ChangesetOperationCallbacks, MergeChangesetInput } from "./ChangesetService.ts"
import {
  ChangesetConflictError,
  ChangesetNotFoundError,
  ForbiddenError,
  HubTransportError,
  QuotaExceededError,
  SandboxNotFoundError,
} from "../src/protocol/Errors.ts"
import {
  type Changeset,
  type CommitInfo,
  type CreateChangesetRequest,
  type DriverLease,
  type ForkSandboxRequest,
  type OpenSandboxRequest,
  type QuotaUsage,
  type RecordCommitRequest,
  type Sandbox,
  type User,
  sandboxIsRunnable,
  repoSlug,
} from "../src/protocol/Schemas.ts"
import { validStopOutcome, validComputeAbsentReceipt, type SandboxStopOutcome } from "./SandboxStop.ts"
import { emptyLease } from "./DriverLease.ts"
import { noRepositoryAdmission, requireRepositoryAdmission, type RepositoryAdmission } from "./RepositoryAdmission.ts"
import {
  buildQuotaUsage,
  checkForkQuota,
  checkGlobalSandboxCapacity,
  checkSandboxCreateQuota,
  DEFAULT_MAX_GLOBAL_ACTIVE_SANDBOXES,
  DEFAULT_QUOTA_LIMITS,
  type QuotaLimits,
  requireDriveSandbox,
  requireRunningSandbox,
  requireMaintainer,
} from "./Policy.ts"

export interface UserUsageCounters {
  readonly forksToday: number
  readonly computeMinutesToday: number
  readonly dayKey: string
}

export interface VisibleSandboxQuery {
  readonly userId: string
  readonly isMaintainer: boolean
  readonly kind?: "empty" | "repo"
  readonly repoSlug?: string
}

export interface HubStore {
  readonly ping?: () => Effect.Effect<void>
  readonly listSandboxes: () => Effect.Effect<ReadonlyArray<Sandbox>>
  readonly listVisibleSandboxes?: (query: VisibleSandboxQuery) => Effect.Effect<ReadonlyArray<Sandbox>>
  readonly countActiveSandboxesForUser?: (
    userId: string,
    isRepoApproved: (org: string, repo: string) => boolean,
  ) => Effect.Effect<number>
  readonly countGlobalActiveSandboxes?: () => Effect.Effect<number>
  readonly findActiveEmptySandbox?: (ownerId: string) => Effect.Effect<Sandbox | null>
  readonly findActiveRepoSandbox?: (slug: string, isMain: boolean, branch?: string) => Effect.Effect<Sandbox | null>
  readonly accrueUserCompute?: (userId: string, nowMs: number) => Effect.Effect<UserUsageCounters>
  readonly accrueSandboxCompute?: (sandboxId: string, nowMs: number, stopped: boolean) => Effect.Effect<void>
  readonly getSandbox: (id: string) => Effect.Effect<Sandbox | null>
  readonly saveSandbox: (sandbox: Sandbox) => Effect.Effect<void>
  readonly insertSandboxIfAbsent: (sandbox: Sandbox) => Effect.Effect<Sandbox>
  readonly modifySandbox: (id: string, update: (current: Sandbox) => Sandbox) => Effect.Effect<Sandbox, SandboxNotFoundError | ChangesetConflictError>
  readonly listChangesets: (repoKey?: string) => Effect.Effect<ReadonlyArray<Changeset>>
  readonly getChangeset: (id: string) => Effect.Effect<Changeset | null>
  readonly saveChangeset: (changeset: Changeset) => Effect.Effect<void>
  readonly compareAndSwapChangeset: (id: string, expected: Changeset | null, next: Changeset, runnableSandboxId?: string) => Effect.Effect<boolean>
  readonly reconcileMerge: (input: ReconcileChangesetMerge) => Effect.Effect<{ changeset: Changeset; mainSandbox: Sandbox }, ChangesetConflictError>
  readonly journal: {
    readonly get: (key: string) => Effect.Effect<string | null>
    readonly put: (key: string, value: string) => Effect.Effect<void>
    readonly compareAndSwap: (key: string, expected: string | null, value: string) => Effect.Effect<boolean>
  }
  readonly getUsage: (userId: string, dayKey: string) => Effect.Effect<UserUsageCounters>
  readonly saveUsage: (userId: string, usage: UserUsageCounters) => Effect.Effect<void>
}

export const utcDayStartMs = (nowMs: number): number => Math.floor(nowMs / 86_400_000) * 86_400_000

const isComputeAccruable = (sb: Sandbox): boolean =>
  !sb.isMain && !sb.id.startsWith("cloud-") && (sb.status === "starting" || sb.status === "ready" || sb.status === "stopping")

export const makeMemoryHubStore = (): HubStore => {
  const sandboxes = new Map<string, Sandbox>()
  const accruedAt = new Map<string, number>()
  const changesets = new Map<string, Changeset>()
  const usage = new Map<string, UserUsageCounters>()
  const journal = new Map<string, string>()

  const getUsageSync = (userId: string, dayKey: string): UserUsageCounters => {
    const current = usage.get(userId)
    if (!current || current.dayKey !== dayKey) return { forksToday: 0, computeMinutesToday: 0, dayKey }
    return current
  }

  const addComputeMinutesSync = (userId: string, nowMs: number, minutes: number): UserUsageCounters => {
    const dayKey = dayKeyOf(nowMs)
    const current = getUsageSync(userId, dayKey)
    if (minutes <= 0) return current
    const next: UserUsageCounters = {
      ...current,
      computeMinutesToday: current.computeMinutesToday + minutes,
    }
    usage.set(userId, next)
    return next
  }

  const accrueSandboxSync = (sb: Sandbox, nowMs: number, stopped: boolean): void => {
    if (sb.isMain || sb.id.startsWith("cloud-")) return
    if (!stopped && !isComputeAccruable(sb)) return
    const dayStart = utcDayStartMs(nowMs)
    const last = accruedAt.get(sb.id) ?? sb.updatedAt
    const start = Math.max(last, dayStart)
    const elapsedMs = Math.max(0, nowMs - start)
    const minutes = stopped ? (elapsedMs >= 1000 ? Math.ceil(elapsedMs / 60_000) : 0) : Math.floor(elapsedMs / 60_000)
    if (stopped) {
      if (minutes > 0) addComputeMinutesSync(sb.ownerId, nowMs, minutes)
      accruedAt.set(sb.id, nowMs)
    } else if (minutes >= 1) {
      addComputeMinutesSync(sb.ownerId, nowMs, minutes)
      accruedAt.set(sb.id, start + minutes * 60_000)
    }
  }

  return {
    ping: () => Effect.void,
    listSandboxes: () => Effect.sync(() => [...sandboxes.values()]),
    listVisibleSandboxes: (query) =>
      Effect.sync(() =>
        [...sandboxes.values()].filter((s) => {
          if (s.status === "stopped") return false
          if (s.id.startsWith("cloud-") && s.ownerId !== query.userId) return false
          if (query.kind && s.kind !== query.kind) return false
          if (query.repoSlug) {
            return s.repo !== null && repoSlug(s.repo.org, s.repo.repo) === query.repoSlug
          }
          if (s.kind === "empty") return s.ownerId === query.userId || query.isMaintainer
          return true
        }),
      ),
    countActiveSandboxesForUser: (userId, isRepoApproved) =>
      Effect.sync(() => {
        let count = 0
        for (const s of sandboxes.values()) {
          if (
            s.ownerId === userId &&
            !s.isMain &&
            s.status !== "stopped" &&
            s.status !== "recovery-required" &&
            (s.repo === null || isRepoApproved(s.repo.org, s.repo.repo))
          ) {
            count += 1
          }
        }
        return count
      }),
    countGlobalActiveSandboxes: () =>
      Effect.sync(() => {
        let count = 0
        for (const s of sandboxes.values()) {
          if (!s.isMain && s.status !== "stopped" && s.status !== "stopping" && s.status !== "recovery-required") {
            count += 1
          }
        }
        return count
      }),
    findActiveEmptySandbox: (ownerId) =>
      Effect.sync(() => {
        let best: Sandbox | null = null
        for (const s of sandboxes.values()) {
          if (
            s.kind === "empty" &&
            !s.id.startsWith("cloud-") &&
            s.ownerId === ownerId &&
            s.status !== "stopped" &&
            s.status !== "stopping" &&
            s.status !== "recovery-required"
          ) {
            if (!best || s.updatedAt > best.updatedAt) best = s
          }
        }
        return best
      }),
    findActiveRepoSandbox: (slug, isMain, branch) =>
      Effect.sync(() => {
        for (const s of sandboxes.values()) {
          if (
            s.kind === "repo" &&
            !s.id.startsWith("cloud-") &&
            s.repo !== null &&
            repoSlug(s.repo.org, s.repo.repo) === slug &&
            (isMain ? s.isMain : s.branch === branch) &&
            s.status !== "stopped" &&
            s.status !== "stopping" &&
            s.status !== "recovery-required"
          ) {
            return s
          }
        }
        return null
      }),
    accrueUserCompute: (userId, nowMs) =>
      Effect.sync(() => {
        for (const s of sandboxes.values()) {
          if (s.ownerId === userId) accrueSandboxSync(s, nowMs, false)
        }
        return getUsageSync(userId, dayKeyOf(nowMs))
      }),
    accrueSandboxCompute: (sandboxId, nowMs, stopped) =>
      Effect.sync(() => {
        const s = sandboxes.get(sandboxId)
        if (s) accrueSandboxSync(s, nowMs, stopped)
      }),
    getSandbox: (id) => Effect.sync(() => sandboxes.get(id) ?? null),
    saveSandbox: (sb) =>
      Effect.sync(() => {
        sandboxes.set(sb.id, sb)
        if (!accruedAt.has(sb.id)) accruedAt.set(sb.id, sb.updatedAt)
      }),
    insertSandboxIfAbsent: (sandbox) => Effect.sync(() => {
      const existing = sandboxes.get(sandbox.id)
      if (existing) return existing
      sandboxes.set(sandbox.id, sandbox)
      accruedAt.set(sandbox.id, sandbox.updatedAt)
      return sandbox
    }),
    modifySandbox: (id, update) => Effect.try({
      try: () => {
        const current = sandboxes.get(id)
        if (!current) throw new SandboxNotFoundError({ sandboxId: id })
        const next = update(current)
        sandboxes.set(id, next)
        return next
      }, catch: (error) => error instanceof SandboxNotFoundError || error instanceof ChangesetConflictError ? error : new ChangesetConflictError({ message: "Sandbox changed." }),
    }),
    listChangesets: (repoKey) =>
      Effect.sync(() => {
        const all = [...changesets.values()]
        const filtered = repoKey
          ? all.filter((c) => repoSlug(c.repo.org, c.repo.repo) === repoKey.toLowerCase())
          : all
        return filtered.sort((a, b) => a.stackIndex - b.stackIndex || a.createdAt - b.createdAt)
      }),
    getChangeset: (id) => Effect.sync(() => changesets.get(id) ?? null),
    saveChangeset: (cs) =>
      Effect.sync(() => {
        changesets.set(cs.id, cs)
      }),
    compareAndSwapChangeset: (id, expected, next, runnableSandboxId) => Effect.sync(() => {
      if (runnableSandboxId !== undefined && !sandboxIsRunnable(sandboxes.get(runnableSandboxId))) return false
      if (JSON.stringify(changesets.get(id) ?? null) !== JSON.stringify(expected)) return false
      changesets.set(id, next)
      return true
    }),
    reconcileMerge: (input) => Effect.try({
      try: () => {
        const result = reconcileChangesetMerge(changesets.get(input.changesetId) ?? null, sandboxes.get(input.mainSandboxId) ?? null, input)
        changesets.set(result.changeset.id, result.changeset)
        sandboxes.set(result.mainSandbox.id, result.mainSandbox)
        for (const [id, child] of changesets) if (child.parentChangesetId === result.changeset.id && child.status === "open") {
          changesets.set(id, { ...child, baseBranch: result.changeset.repo.defaultBranch })
        }
        return result
      }, catch: (error) => error instanceof ChangesetConflictError ? error : new ChangesetConflictError({ message: "Could not reconcile storage landing." }),
    }),
    journal: {
      get: (key) => Effect.sync(() => journal.get(key) ?? null),
      put: (key, value) => Effect.sync(() => { journal.set(key, value) }),
      compareAndSwap: (key, expected, value) => Effect.sync(() => {
        if ((journal.get(key) ?? null) !== expected) return false
        journal.set(key, value)
        return true
      }),
    },
    getUsage: (userId, dayKey) =>
      Effect.sync(() => {
        const current = usage.get(userId)
        if (!current || current.dayKey !== dayKey) {
          return { forksToday: 0, computeMinutesToday: 0, dayKey }
        }
        return current
      }),
    saveUsage: (userId, next) =>
      Effect.sync(() => {
        usage.set(userId, next)
      }),
  }
}

const dayKeyOf = (now: number): string => new Date(now).toISOString().slice(0, 10)

const randomId = (prefix: string): string => {
  const raw =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10)
  return `${prefix}-${raw}`
}

const sanitizeBranch = (raw: string): string =>
  raw
    .trim()
    .replace(/[^a-zA-Z0-9._/-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "fork"

export interface HubCoreOptions {
  readonly store: HubStore
  readonly admission?: RepositoryAdmission
  readonly prepareRepository?: (user: User, org: string, repo: string) => Effect.Effect<void, ForbiddenError | HubTransportError>
  readonly prepareFork?: (user: User, source: Sandbox, fork: Sandbox) => Effect.Effect<void, ForbiddenError | HubTransportError>
  readonly authorizeRecoveryRead?: (user: User, sandbox: Sandbox) => Effect.Effect<void, ForbiddenError | HubTransportError>
  readonly changesetOperations?: ChangesetOperations
  readonly changesetStorage?: Omit<ChangesetOperationCallbacks, "finalize"> & {
    readonly repository: (user: User, org: string, repo: string) => Effect.Effect<import("../src/protocol/Schemas.ts").RepoRef, ChangesetConflictError | ForbiddenError | HubTransportError>
    readonly authorizeCapture: (user: User, sandbox: Sandbox) => Effect.Effect<void, ChangesetConflictError | ForbiddenError | HubTransportError>
    readonly authorizeMerge: (user: User, snapshot: import("../src/protocol/Schemas.ts").ChangesetSnapshot) => Effect.Effect<void, ChangesetConflictError | ForbiddenError | HubTransportError>
    readonly verifyLanding: (user: User, receipt: import("../src/protocol/Schemas.ts").ChangesetLandReceipt, currentMainCommitId: string) => Effect.Effect<CommitInfo, ChangesetConflictError | ForbiddenError | HubTransportError>
    readonly readFork?: (sandbox: Sandbox) => Effect.Effect<{ readonly head: CommitInfo | null; readonly storageHeadCommitId: string; readonly commits: ReadonlyArray<CommitInfo> }, ForbiddenError | HubTransportError>
    readonly readMain: (user: User, repo: { org: string; repo: string; defaultBranch: string }) => Effect.Effect<CommitInfo, ChangesetConflictError | ForbiddenError | HubTransportError>
  }
  readonly limits?: QuotaLimits
  readonly now?: () => number
}

const recoveryReadOmissions = Metric.counter("smithers_sh_recovery_read_omissions", { incremental: true })

export class HubCore {
  readonly admission: RepositoryAdmission
  readonly #store: HubStore
  readonly #limits: QuotaLimits
  readonly #now: () => number
  readonly #prepareRepository: HubCoreOptions["prepareRepository"]
  readonly #prepareFork: HubCoreOptions["prepareFork"]
  readonly preparesForks: boolean
  #changesetOperations: ChangesetOperations | undefined
  readonly #authorizeRecoveryRead: HubCoreOptions["authorizeRecoveryRead"]
  readonly #changesetStorage: HubCoreOptions["changesetStorage"]

  constructor(options: HubCoreOptions) {
    this.#authorizeRecoveryRead = options.authorizeRecoveryRead
    this.#changesetOperations = options.changesetOperations
    this.#changesetStorage = options.changesetStorage
    this.admission = options.admission ?? noRepositoryAdmission
    this.#store = options.store
    this.#limits = options.limits ?? DEFAULT_QUOTA_LIMITS
    this.#now = options.now ?? (() => Date.now())
    this.#prepareRepository = options.prepareRepository
    this.#prepareFork = options.prepareFork
    this.preparesForks = options.prepareFork !== undefined
  }

  setChangesetOperations(operations: ChangesetOperations): void {
    if (this.#changesetOperations && this.#changesetOperations !== operations) throw new Error("Changeset operations are already bound")
    this.#changesetOperations = operations
  }

  finalizeChangesetMerge(input: MergeChangesetInput, receipt: import("../src/protocol/Schemas.ts").ChangesetLandReceipt): Effect.Effect<void, ChangesetConflictError | ForbiddenError | HubTransportError> {
    const self = this
    return Effect.gen(function* () {
      yield* requireMaintainer(input.user, "merge changesets into main")
      const cs = yield* self.#store.getChangeset(input.changesetId)
      if (!cs || !self.#changesetStorage) return yield* Effect.fail(new ChangesetConflictError({ message: "Verified changeset storage is unavailable." }))
      yield* requireRepositoryAdmission(self.admission, cs.repo.org, cs.repo.repo)
      yield* self.#changesetStorage.authorizeMerge(input.user, input.snapshot)
      const mainSandboxId = `main-${repoSlug(cs.repo.org, cs.repo.repo).replace("/", "-")}`
      const observedMain = yield* self.#store.getSandbox(mainSandboxId)
      if (!observedMain) return yield* Effect.fail(new ChangesetConflictError({ message: "Main sandbox projection is unavailable." }))
      const currentMainCommit = yield* self.#changesetStorage.readMain(input.user, cs.repo)
      const landedCommit = yield* self.#changesetStorage.verifyLanding(input.user, receipt, currentMainCommit.sha)
      yield* self.#store.reconcileMerge({ changesetId: cs.id, receipt, currentMainCommit, landedCommit,
        expectedMainHead: observedMain.storageHeadCommitId ?? null, mainSandboxId, now: self.#now() })
    })
  }

  ping(): Effect.Effect<void> {
    return this.#store.ping ? this.#store.ping() : Effect.void
  }

  recordComputeActivity(sandboxId: string): Effect.Effect<void> {
    return this.#store.accrueSandboxCompute
      ? this.#store.accrueSandboxCompute(sandboxId, this.#now(), false)
      : Effect.void
  }

  quotaOf(user: User): Effect.Effect<QuotaUsage> {
    const self = this
    return Effect.gen(function* () {
      const now = self.#now()
      const dayKey = dayKeyOf(now)
      const [activeSandboxes, counters] = yield* Effect.all([
        self.#store.countActiveSandboxesForUser
          ? self.#store.countActiveSandboxesForUser(user.id, (org, repo) => self.admission.isApproved(org, repo))
          : self.#store.listSandboxes().pipe(
            Effect.map((all) =>
              all.filter(
                (s) => s.ownerId === user.id && !s.isMain && s.status !== "stopped" && s.status !== "recovery-required" &&
                  (s.repo === null || self.admission.isApproved(s.repo.org, s.repo.repo)),
              ).length,
            ),
          ),
        self.#store.accrueUserCompute
          ? self.#store.accrueUserCompute(user.id, now)
          : self.#store.getUsage(user.id, dayKey),
      ])
      return buildQuotaUsage(
        user,
        {
          activeSandboxes,
          forksToday: counters.forksToday,
          computeMinutesToday: counters.computeMinutesToday,
        },
        self.#limits,
      )
    })
  }

  /** Read projection only: native storage commits never require an app hook. */
  #projectSandbox(sandbox: Sandbox, tolerateUnavailable = false): Effect.Effect<Sandbox, ForbiddenError | HubTransportError> {
    const read = this.#changesetStorage?.readFork
    if (!read || !sandbox.repo || sandbox.isMain || sandbox.status === "recovery-required") return Effect.succeed(sandbox)
    return read(sandbox).pipe(Effect.map(projected => {
      const commits = [...sandbox.commits]
      for (const commit of projected.commits) {
        const existing = commits.findIndex(entry => entry.sha === commit.sha)
        if (existing < 0) commits.push(commit)
        else commits[existing] = commit
      }
      const { storageReadError: _stale, ...metadata } = sandbox
      return { ...metadata, headCommit: projected.head ?? sandbox.headCommit, commits, storageHeadCommitId: projected.storageHeadCommitId }
    }), Effect.catch(error => {
      if (!tolerateUnavailable) return Effect.fail(error)
      const { storageHeadCommitId: _unverified, ...metadata } = sandbox
      return Effect.succeed({ ...metadata, storageReadError: error instanceof ForbiddenError ? "forbidden" as const : "unavailable" as const })
    }))
  }

  #authorizeRecovery(user: User, sandbox: Sandbox): Effect.Effect<void, ForbiddenError | HubTransportError> {
    if (sandbox.status !== "recovery-required") return Effect.void
    if (this.#authorizeRecoveryRead) return this.#authorizeRecoveryRead(user, sandbox)
    return sandbox.ownerId === user.id ? Effect.void : Effect.fail(new ForbiddenError({ code: "sandbox_read_only", message: "Sandbox is unavailable." }))
  }

  getSandboxForUser(user: User, sandboxId: string, projectCommits = true): Effect.Effect<Sandbox, SandboxNotFoundError | ForbiddenError | HubTransportError> {
    return this.getSandbox(sandboxId, projectCommits).pipe(Effect.tap(sandbox => this.#authorizeRecovery(user, sandbox)))
  }

  listSandboxes(
    user: User,
    filter?: { readonly org?: string; readonly repo?: string; readonly kind?: "empty" | "repo" },
  ): Effect.Effect<ReadonlyArray<Sandbox>, ForbiddenError | HubTransportError> {
    const self = this
    return Effect.gen(function* () {
      const targetSlug = filter?.org && filter?.repo ? repoSlug(filter.org, filter.repo) : undefined
      const candidate = self.#store.listVisibleSandboxes
        ? yield* self.#store.listVisibleSandboxes({
          userId: user.id,
          isMaintainer: user.role === "maintainer",
          ...(filter?.kind !== undefined ? { kind: filter.kind } : {}),
          ...(targetSlug !== undefined ? { repoSlug: targetSlug } : {}),
        })
        : yield* self.#store.listSandboxes()
      const visible = candidate
        .filter((s) => {
          if (s.status === "stopped" || (s.id.startsWith("cloud-") && s.ownerId !== user.id)) return false
          if (s.repo && !self.admission.isApproved(s.repo.org, s.repo.repo)) return false
          if (filter?.kind && s.kind !== filter.kind) return false
          if (targetSlug !== undefined) {
            return s.repo !== null && repoSlug(s.repo.org, s.repo.repo) === targetSlug
          }
          if (s.kind === "empty") return s.ownerId === user.id || user.role === "maintainer"
          return true
        })
        .sort((a, b) => Number(b.isMain) - Number(a.isMain) || b.updatedAt - a.updatedAt)
      const authorized = yield* Effect.forEach(visible, sandbox => self.#authorizeRecovery(user, sandbox).pipe(
        Effect.as(sandbox), Effect.catch(error => {
          const reason = error instanceof ForbiddenError ? "forbidden" : "unavailable"
          return Metric.update(Metric.withAttributes(recoveryReadOmissions, { reason }), 1).pipe(
            Effect.andThen(reason === "unavailable" ? Effect.logWarning("sh.recovery_read.omitted").pipe(Effect.annotateLogs({ reason })) : Effect.void),
            Effect.as(null),
          )
        }),
      ), { concurrency: 8 })
      return yield* Effect.forEach(authorized.filter((sandbox): sandbox is Sandbox => sandbox !== null), sandbox => self.#projectSandbox(sandbox, true), { concurrency: 8 })
    })
  }

  getSandbox(sandboxId: string, projectCommits = true): Effect.Effect<Sandbox, SandboxNotFoundError | ForbiddenError | HubTransportError> {
    const self = this
    return Effect.gen(function* () {
      const sb = yield* self.#store.getSandbox(sandboxId)
      if (!sb) return yield* Effect.fail(new SandboxNotFoundError({ sandboxId }))
      if (sb.repo) yield* requireRepositoryAdmission(self.admission, sb.repo.org, sb.repo.repo)
      return projectCommits ? yield* self.#projectSandbox(sb) : sb
    })
  }

  #checkGlobalCapacity(): Effect.Effect<void, HubTransportError> {
    const self = this
    const limit = self.#limits.maxGlobalActiveSandboxes ?? DEFAULT_MAX_GLOBAL_ACTIVE_SANDBOXES
    if (self.#store.countGlobalActiveSandboxes) {
      return self.#store.countGlobalActiveSandboxes().pipe(
        Effect.flatMap((count) => checkGlobalSandboxCapacity(count, limit)),
      )
    }
    return self.#store.listSandboxes().pipe(
      Effect.map((all) =>
        all.filter((s) => !s.isMain && s.status !== "stopped" && s.status !== "stopping" && s.status !== "recovery-required").length,
      ),
      Effect.flatMap((count) => checkGlobalSandboxCapacity(count, limit)),
    )
  }

  openSandbox(
    user: User,
    req: OpenSandboxRequest,
  ): Effect.Effect<Sandbox, QuotaExceededError | ForbiddenError | HubTransportError | ChangesetConflictError | SandboxNotFoundError> {
    const self = this
    return Effect.gen(function* () {
      const now = self.#now()

      if (req.kind === "empty") {
        // Reuse the user's most recent active empty sandbox if one already exists
        const existing = self.#store.findActiveEmptySandbox
          ? yield* self.#store.findActiveEmptySandbox(user.id)
          : (yield* self.#store.listSandboxes()).find(
            (s) => s.kind === "empty" && !s.id.startsWith("cloud-") && s.ownerId === user.id && s.status !== "stopped" && s.status !== "stopping" && s.status !== "recovery-required",
          ) ?? null
        if (existing) return existing

        const quota = yield* self.quotaOf(user)
        yield* checkSandboxCreateQuota(user, quota)
        yield* self.#checkGlobalCapacity()

        const sandbox: Sandbox = {
          id: randomId("sb"),
          kind: "empty",
          repo: null,
          branch: "scratch",
          isMain: false,
          parentSandboxId: null,
          ownerId: user.id,
          ownerLogin: user.login,
          status: "ready",
          headCommit: null,
          commits: [],
          lease: emptyLease(),
          createdAt: now,
          updatedAt: now,
        }
        yield* self.#store.saveSandbox(sandbox)
        return sandbox
      }

      const org = (req.org ?? "").trim().toLowerCase()
      const repo = (req.repo ?? "").trim().toLowerCase().replace(/\.git$/, "")
      if (!org || !repo) {
        return yield* Effect.fail(
          new ForbiddenError({
            code: "invalid_repo",
            message: "Repository org and name are required.",
          }),
        )
      }

      yield* requireRepositoryAdmission(self.admission, org, repo)
      if (self.#prepareRepository) yield* self.#prepareRepository(user, org, repo)
      const repository = self.#changesetStorage ? yield* self.#changesetStorage.repository(user, org, repo) : { org, repo, defaultBranch: "main" }
      const targetBranch = req.branch?.trim() || repository.defaultBranch
      const isMain = targetBranch === repository.defaultBranch
      const slug = repoSlug(org, repo)

      const existing = self.#store.findActiveRepoSandbox
        ? yield* self.#store.findActiveRepoSandbox(slug, isMain, isMain ? undefined : targetBranch)
        : (yield* self.#store.listSandboxes()).find(
          (s) =>
            s.kind === "repo" && !s.id.startsWith("cloud-") &&
            s.repo !== null &&
            repoSlug(s.repo.org, s.repo.repo) === slug &&
            (isMain ? s.isMain : s.branch === targetBranch) &&
            s.status !== "stopped" && s.status !== "stopping" && s.status !== "recovery-required",
        ) ?? null
      if (existing) {
        if (existing.isMain && (existing.branch !== repository.defaultBranch || existing.repo?.defaultBranch !== repository.defaultBranch)) {
          return yield* self.#store.modifySandbox(existing.id, (current) => current.repo?.defaultBranch === repository.defaultBranch && current.branch === repository.defaultBranch
            ? current : { ...current, branch: repository.defaultBranch, repo: repository,
                headCommit: null, storageHeadCommitId: undefined, updatedAt: now })
        }
        return existing
      }

      // Non-maintainers can view/initialize the shared main sandbox (read-only),
      // while personal branch sandboxes count against quota.
      if (!isMain) {
        const quota = yield* self.quotaOf(user)
        yield* checkSandboxCreateQuota(user, quota)
        yield* self.#checkGlobalCapacity()
      }

      const sandbox: Sandbox = {
        id: isMain ? `main-${org.toLowerCase()}-${repo.toLowerCase()}` : randomId("sb"),
        kind: "repo",
        repo: repository,
        branch: targetBranch,
        isMain,
        parentSandboxId: null,
        ownerId: user.id,
        ownerLogin: user.login,
        status: "ready",
        headCommit: null,
        commits: [],
        lease: emptyLease(),
        createdAt: now,
        updatedAt: now,
      }
      if (isMain) return yield* self.#store.insertSandboxIfAbsent(sandbox)
      yield* self.#store.saveSandbox(sandbox)
      return sandbox
    })
  }

  forkSandbox(
    user: User,
    req: ForkSandboxRequest,
    reservedId?: string,
  ): Effect.Effect<Sandbox, SandboxNotFoundError | QuotaExceededError | ForbiddenError | HubTransportError> {
    const self = this
    return Effect.gen(function* () {
      const source = yield* self.getSandboxForUser(user, req.sourceSandboxId)
      yield* requireRunningSandbox(source)
      const quota = yield* self.quotaOf(user)
      yield* checkForkQuota(user, quota)
      yield* self.#checkGlobalCapacity()

      const now = self.#now()
      const dayKey = dayKeyOf(now)
      const counters = yield* self.#store.getUsage(user.id, dayKey)
      const branchName = sanitizeBranch(
        req.branch ?? `${user.login}/${randomId("fork").slice(5)}`,
      )

      const forked: Sandbox = {
        id: reservedId ?? randomId("sb"),
        kind: source.kind,
        repo: source.repo,
        branch: branchName,
        isMain: false,
        parentSandboxId: source.id,
        ownerId: user.id,
        ownerLogin: user.login,
        status: "ready",
        headCommit: source.headCommit,
        commits: [...source.commits],
        lease: emptyLease(),
        createdAt: now,
        updatedAt: now,
      }
      if (self.#prepareFork) yield* self.#prepareFork(user, source, forked)
      yield* self.#store.saveSandbox(forked)
      yield* self.#store.saveUsage(user.id, {
        ...counters,
        forksToday: counters.forksToday + 1,
      })
      return forked
    })
  }

  // A scheduled shutdown must survive repository removal. Only the persisted
  // lease owner and exact paid fork can take this path. No files are projected.
  #forStop(user: User, sandboxId: string, lease?: string) {
    if (!lease) return this.getSandbox(sandboxId, false)
    const store = this.#store
    return Effect.gen(function* () {
      const sandbox = yield* store.getSandbox(sandboxId)
      if (!sandbox) return yield* Effect.fail(new SandboxNotFoundError({ sandboxId }))
      if (sandboxId !== "cloud-" + lease || sandbox.ownerId !== user.id || sandbox.isMain) {
        return yield* Effect.fail(new ForbiddenError({ code: "sandbox_read_only", message: "Invalid session owner." }))
      }
      return sandbox
    })
  }

  /** Reserve one immutable stop intent without releasing its charged quota. */
  requestStopSandbox(user: User, sandboxId: string, lease?: string) {
    const self = this
    return Effect.gen(function* () {
      const observed = yield* self.#forStop(user, sandboxId, lease)
      if (lease && (observed.status === "stopped" || observed.status === "recovery-required")) return observed
      yield* self.#authorizeRecovery(user, observed)
      if (observed.isMain) return yield* Effect.fail(new ForbiddenError({ code: "cannot_stop_main", message: "The main branch sandbox cannot be stopped." }))
      yield* requireDriveSandbox(user, observed)
      const operationId = observed.stopOperationId ?? crypto.randomUUID()
      return yield* self.#store.modifySandbox(sandboxId, current => (current.status === "stopped" || current.status === "recovery-required") ? current : {
        ...current, status: "stopping", stopOperationId: current.stopOperationId ?? operationId,
        lease: emptyLease(), updatedAt: self.#now(),
      })
    })
  }

  /** Called only after a host verifies checkpoint+stop or confirmed absence without a checkpoint. */
  finalizeStopSandbox(user: User, sandboxId: string, receipt: SandboxStopOutcome, lease?: string) {
    const self = this
    return Effect.gen(function* () {
      const observed = yield* self.#forStop(user, sandboxId, lease)
      yield* requireDriveSandbox(user, observed)
      if (!observed.stopOperationId || !validStopOutcome(receipt, sandboxId, observed.stopOperationId)) return yield* Effect.fail(new HubTransportError({ code: "stop_receipt_invalid", status: 503, message: "Stop is not confirmed. Retry Stop." }))
      const key = "sandbox-stop/receipt/" + observed.stopOperationId
      const recovery = validComputeAbsentReceipt(receipt, sandboxId, observed.stopOperationId)
      const completionStatus = recovery ? "recovery-required" as const : "stopped" as const
      const encoded = recovery
        ? JSON.stringify({ sandboxId, operationId: receipt.operationId, outcome: "compute-absent", computeStopped: true, absenceVerified: true, checkpointAvailable: false })
        : JSON.stringify({ sandboxId, operationId: receipt.operationId, checkpointKind: receipt.checkpointKind, checkpointId: receipt.checkpointId, ...(receipt.checkpointImage === undefined ? {} : { checkpointImage: receipt.checkpointImage }), ...(receipt.checkpointSize === undefined ? {} : { checkpointSize: receipt.checkpointSize }), computeStopped: true })
      if (!(yield* self.#store.journal.compareAndSwap(key, null, encoded)) && (yield* self.#store.journal.get(key)) !== encoded) return yield* Effect.fail(new ChangesetConflictError({ message: "Stop completion identity changed." }))
      const wasStopping = observed.status === "stopping"
      const now = self.#now()
      const completed = yield* self.#store.modifySandbox(sandboxId, current => {
        if (current.stopOperationId !== receipt.operationId || (current.status !== "stopping" && current.status !== completionStatus)) throw new ChangesetConflictError({ message: "Stop request changed." })
        return { ...current, status: completionStatus, lease: emptyLease(), updatedAt: now }
      })
      if (completed.status !== completionStatus || completed.stopOperationId !== receipt.operationId) return yield* Effect.fail(new ChangesetConflictError({ message: "Stop request changed." }))
      if (wasStopping && self.#store.accrueSandboxCompute) {
        yield* self.#store.accrueSandboxCompute(sandboxId, now, true)
      }
      return completed
    })
  }

  /**
   * Committing inside a sandbox is the same thing as committing on the hub itself:
   * - Validates drive permission (main branch is maintainer-only).
   * - Appends the commit to the sandbox's canonical hub branch state.
   * - Keeps any open changeset attached to this sandbox in sync automatically.
   */
  recordCommit(
    user: User,
    sandboxId: string,
    req: RecordCommitRequest,
  ): Effect.Effect<
    { readonly sandbox: Sandbox; readonly commit: CommitInfo },
    SandboxNotFoundError | ForbiddenError | ChangesetConflictError | HubTransportError
  > {
    const self = this
    return Effect.gen(function* () {
      const sb = yield* self.getSandbox(sandboxId, false)
      yield* self.#authorizeRecovery(user, sb)
      yield* requireRunningSandbox(sb)
      yield* requireDriveSandbox(user, sb)

      const now = self.#now()
      let commit: CommitInfo = {
        sha: req.sha,
        message: req.message,
        author: req.author || user.login,
        branch: req.branch || sb.branch,
        timestamp: req.timestamp ?? now,
      }

      if (sb.isMain) {
        if (!sb.repo || !self.#changesetStorage) return yield* Effect.fail(new ChangesetConflictError({ message: "Main commit receipts require verified storage." }))
        const verified = yield* self.#changesetStorage.readMain(user, sb.repo)
        if (req.sha !== verified.sha) return yield* Effect.fail(new ChangesetConflictError({ message: "Commit receipt does not match actual storage main." }))
        commit = verified
      }
      const nextSandbox = yield* self.#store.modifySandbox(sb.id, (current) => {
        if (!sandboxIsRunnable(current)) throw new ChangesetConflictError({ message: "Sandbox is no longer running." })
        if (sb.isMain && current.storageHeadCommitId !== sb.storageHeadCommitId && current.storageHeadCommitId !== commit.sha) {
          throw new ChangesetConflictError({ message: "Main advanced before this commit receipt." })
        }
        return { ...current, headCommit: commit,
          commits: current.commits.some((entry) => entry.sha === commit.sha) ? current.commits : [...current.commits, commit],
          ...(sb.isMain ? { storageHeadCommitId: commit.sha } : {}), updatedAt: now,
        }
      })

      if (self.#store.accrueSandboxCompute) {
        yield* self.#store.accrueSandboxCompute(sb.id, now, false)
      }
      return { sandbox: nextSandbox, commit }
    })
  }

  updateLease(
    sandboxId: string,
    updater: (lease: DriverLease) => DriverLease,
  ): Effect.Effect<Sandbox, SandboxNotFoundError | ForbiddenError | HubTransportError | ChangesetConflictError> {
    const self = this
    return Effect.gen(function* () {
      const sb = yield* self.getSandbox(sandboxId, false)
      const now = self.#now()
      const updated = yield* self.#store.modifySandbox(sandboxId, (current) => {
        const lease = updater(current.lease)
        if (!sandboxIsRunnable(current)) {
          if (lease.driver !== null || lease.viewers.length !== 0) throw new ChangesetConflictError({ message: "Sandbox is no longer running." })
          return { ...current, lease: emptyLease() }
        }
        return { ...current, lease, updatedAt: now }
      })
      if (self.#store.accrueSandboxCompute && sandboxIsRunnable(sb)) {
        yield* self.#store.accrueSandboxCompute(sandboxId, now, false)
      }
      return updated
    })
  }

  listChangesets(
    org: string,
    repo: string,
  ): Effect.Effect<ReadonlyArray<Changeset>, ForbiddenError> {
    return requireRepositoryAdmission(this.admission, org, repo).pipe(Effect.flatMap(() => this.#store.listChangesets(repoSlug(org, repo))))
  }

  createChangeset(
    user: User,
    req: CreateChangesetRequest,
  ): Effect.Effect<
    Changeset,
    SandboxNotFoundError | ForbiddenError | ChangesetNotFoundError | ChangesetConflictError | HubTransportError
  > {
    const self = this
    return Effect.gen(function* () {
      const sb = yield* self.getSandbox(req.sandboxId, false)
      yield* self.#authorizeRecovery(user, sb)
      yield* requireDriveSandbox(user, sb)

      if (!sb.repo) {
        return yield* Effect.fail(
          new ChangesetConflictError({
            message: "Empty scratch sandboxes do not belong to a repository. Open a repo sandbox to create a changeset.",
          }),
        )
      }
      if (sb.isMain) {
        return yield* Effect.fail(
          new ChangesetConflictError({
            message: "Commits in the main sandbox land directly on main; fork a sandbox to create a stacked changeset.",
          }),
        )
      }

      if (!self.#changesetOperations || !self.#changesetStorage) return yield* Effect.fail(new ChangesetConflictError({ message: "Verified changeset storage is unavailable." }))
      yield* self.#changesetStorage.authorizeCapture(user, sb)
      if (req.requestId !== undefined && !/^[A-Za-z0-9._-]{1,48}$/.test(req.requestId)) return yield* Effect.fail(new ChangesetConflictError({ message: "Invalid changeset request key." }))
      const id = req.requestId ? `cs-${req.requestId}` : randomId("cs")
      const existing = yield* self.#store.getChangeset(id)
      if (existing && (existing.authorId !== user.id || existing.sandboxId !== sb.id || existing.title !== (req.title.trim() || sb.branch) ||
          (existing.requestParentChangesetId ?? null) !== (req.parentChangesetId ?? null))) {
        return yield* Effect.fail(new ChangesetConflictError({ message: "Changeset request key belongs to a different request." }))
      }
      if (existing?.storageSnapshot) return existing
      // A persisted person-authorized capture only reads retained storage and
      // seals its identity-bound receipt. Stop fences new intents, not replay
      // or completion of that immutable review snapshot.
      if (!existing) yield* requireRunningSandbox(sb)
      const projected = existing ? sb : yield* self.#projectSandbox(sb)
      let baseBranch = sb.repo.defaultBranch
      let stackIndex = 0
      let parentChangesetId: string | null = existing?.parentChangesetId ?? req.parentChangesetId ?? null

      if (parentChangesetId) {
        const parent = yield* self.#store.getChangeset(parentChangesetId)
        if (!parent) {
          return yield* Effect.fail(new ChangesetNotFoundError({ changesetId: parentChangesetId }))
        }
        if (repoSlug(parent.repo.org, parent.repo.repo) !== repoSlug(sb.repo.org, sb.repo.repo)) {
          return yield* Effect.fail(
            new ChangesetConflictError({
              message: "Parent changeset belongs to a different repository.",
            }),
          )
        }
        baseBranch = parent.status === "merged" ? sb.repo.defaultBranch : parent.branch
        stackIndex = parent.stackIndex + 1
      } else if (!existing && sb.parentSandboxId) {
        // Automatically stack onto an open changeset if this sandbox was forked from one!
        const repoChangesets = yield* self.#store.listChangesets(repoSlug(sb.repo.org, sb.repo.repo))
        const inferredParent = repoChangesets.find(
          (c) => c.sandboxId === sb.parentSandboxId && c.status === "open",
        )
        if (inferredParent) {
          parentChangesetId = inferredParent.id
          baseBranch = inferredParent.branch
          stackIndex = inferredParent.stackIndex + 1
        }
      }

      const parent = parentChangesetId ? yield* self.#store.getChangeset(parentChangesetId) : null
      if (parent && !parent.storageSnapshot) return yield* Effect.fail(new ChangesetConflictError({ message: "Parent changeset has no verified storage snapshot." }))
      const now = self.#now()
      const changeset: Changeset = existing ?? {
        id,
        repo: sb.repo,
        sandboxId: sb.id,
        branch: sb.branch,
        baseBranch,
        parentChangesetId,
        requestParentChangesetId: req.parentChangesetId ?? null,
        title: req.title.trim() || sb.branch,
        status: "capturing",
        commits: [...projected.commits],
        authorId: user.id,
        authorLogin: user.login,
        stackIndex,
        createdAt: now,
        mergedAt: null,
      }
      // Insert once: duplicate requests and old continuations cannot reopen a landed row.
      if (!existing && !(yield* self.#store.compareAndSwapChangeset(id, null, changeset, sb.id))) {
        const current = yield* self.#store.getSandbox(sb.id)
        if (current) yield* requireRunningSandbox(current)
        return yield* Effect.fail(new ChangesetConflictError({ message: "Changeset request is already being captured. Retry the same request." }))
      }
      const snapshot = yield* self.#changesetOperations.capture({ user, sandbox: projected, snapshotId: id,
        ...(parent?.storageSnapshot ? { parentSnapshotId: parent.storageSnapshot.snapshotId } : {}) })
      const latest = yield* self.#store.getChangeset(id)
      if (latest?.storageSnapshot) return latest
      if (!latest || latest.status !== "capturing") return yield* Effect.fail(new ChangesetConflictError({ message: "Changeset capture changed. Retry the same request." }))
      const captured: Changeset = {
        ...latest, status: "open", storageSnapshot: snapshot,
        commits: latest.commits.some(commit => commit.sha === snapshot.headCommitId) ? latest.commits : [
          ...latest.commits, { sha: snapshot.headCommitId, message: latest.title, author: user.login, branch: latest.branch, timestamp: now },
        ],
      }
      if (!(yield* self.#store.compareAndSwapChangeset(id, latest, captured))) {
        const observed = yield* self.#store.getChangeset(id)
        if (observed?.storageSnapshot?.snapshotId === snapshot.snapshotId) return observed
        return yield* Effect.fail(new ChangesetConflictError({ message: "Changeset capture changed. Retry the same request." }))
      }
      return captured
    })
  }

  mergeChangeset(
    user: User,
    changesetId: string,
    authority: "person" | "agent" = "agent",
  ): Effect.Effect<
    { readonly changeset: Changeset; readonly mainSandbox: Sandbox },
    ChangesetNotFoundError | ForbiddenError | ChangesetConflictError | HubTransportError
  > {
    const self = this
    return Effect.gen(function* () {
      if (authority !== "person") return yield* Effect.fail(new ForbiddenError({ code: "person_required", message: "A person must merge this changeset." }))
      yield* requireMaintainer(user, "merge changesets into main")
      const cs = yield* self.#store.getChangeset(changesetId)
      if (!cs) return yield* Effect.fail(new ChangesetNotFoundError({ changesetId }))
      yield* requireRepositoryAdmission(self.admission, cs.repo.org, cs.repo.repo)
      if (!cs.storageSnapshot || !self.#changesetOperations) return yield* Effect.fail(new ChangesetConflictError({ message: "Changeset has no verified storage snapshot." }))
      if (!self.#changesetStorage) return yield* Effect.fail(new ChangesetConflictError({ message: "Verified changeset storage is unavailable." }))
      yield* self.#changesetStorage.authorizeMerge(user, cs.storageSnapshot)
      if (cs.status === "merged" && cs.landReceipt) {
        const currentMain = yield* self.#store.getSandbox(`main-${repoSlug(cs.repo.org, cs.repo.repo).replace("/", "-")}`)
        if (!currentMain) return yield* Effect.fail(new ChangesetConflictError({ message: "Main sandbox projection is unavailable." }))
        return { changeset: cs, mainSandbox: currentMain }
      }
      if (cs.status === "merged" && !cs.landReceipt) return yield* Effect.fail(new ChangesetConflictError({ message: "Legacy merge has no verified storage receipt." }))
      if (cs.status !== "open" && cs.status !== "merged") return yield* Effect.fail(new ChangesetConflictError({ message: "Changeset is closed." }))
      if (cs.parentChangesetId) {
        const parent = yield* self.#store.getChangeset(cs.parentChangesetId)
        if (!parent || parent.status !== "merged" || !parent.landReceipt || parent.storageSnapshot?.snapshotId !== cs.storageSnapshot.parentSnapshotId) {
          return yield* Effect.fail(new ChangesetConflictError({ message: "Merge the verified parent changeset first." }))
        }
      }
      yield* self.#changesetOperations.merge({ user, changesetId, snapshot: cs.storageSnapshot,
        operationId: `land-${cs.id}-${cs.storageSnapshot.snapshotId}` })
      // Durable flow results may be older than a subsequent merge; read current projections.
      const changeset = yield* self.#store.getChangeset(changesetId)
      const mainSandbox = yield* self.#store.getSandbox(`main-${repoSlug(cs.repo.org, cs.repo.repo).replace("/", "-")}`)
      if (!changeset?.landReceipt || changeset.status !== "merged" || !mainSandbox) return yield* Effect.fail(new ChangesetConflictError({ message: "Storage landed; application reconciliation must be retried." }))
      return { changeset, mainSandbox }
    })
  }
}
