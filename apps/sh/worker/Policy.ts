import { Config, Effect } from "effect"
import { ForbiddenError, HubTransportError, QuotaExceededError, UnauthorizedError } from "../src/protocol/Errors.ts"
import { recoveryMessage, type QuotaUsage, type Sandbox, type User } from "../src/protocol/Schemas.ts"

export interface QuotaLimits {
  readonly maxSandboxes: number
  readonly maxForksPerDay: number
  readonly maxComputeMinutesPerDay: number
  readonly maxGlobalActiveSandboxes?: number
}

export const DEFAULT_MAX_GLOBAL_ACTIVE_SANDBOXES = 500

export const DEFAULT_QUOTA_LIMITS: QuotaLimits = {
  maxSandboxes: 2,
  maxForksPerDay: 5,
  maxComputeMinutesPerDay: 120,
  maxGlobalActiveSandboxes: DEFAULT_MAX_GLOBAL_ACTIVE_SANDBOXES,
}

export const quotaLimitsConfig = Effect.gen(function* () {
  const maxSandboxes = yield* Config.Number("NON_MAINTAINER_MAX_SANDBOXES").pipe(
    Config.withDefault(DEFAULT_QUOTA_LIMITS.maxSandboxes),
  )
  const maxForksPerDay = yield* Config.Number("NON_MAINTAINER_MAX_FORKS_PER_DAY").pipe(
    Config.withDefault(DEFAULT_QUOTA_LIMITS.maxForksPerDay),
  )
  const maxComputeMinutesPerDay = yield* Config.Number("NON_MAINTAINER_MAX_COMPUTE_MINUTES_PER_DAY").pipe(
    Config.withDefault(DEFAULT_QUOTA_LIMITS.maxComputeMinutesPerDay),
  )
  const maxGlobalActiveSandboxes = yield* Config.Number("MAX_GLOBAL_ACTIVE_SANDBOXES").pipe(
    Config.withDefault(DEFAULT_MAX_GLOBAL_ACTIVE_SANDBOXES),
  )
  return { maxSandboxes, maxForksPerDay, maxComputeMinutesPerDay, maxGlobalActiveSandboxes } satisfies QuotaLimits
})

export const isMaintainer = (user: User): boolean => user.role === "maintainer"

export const requireUser = (
  user: User | null,
): Effect.Effect<User, UnauthorizedError> =>
  user === null
    ? Effect.fail(new UnauthorizedError({ message: "Sign in with GitHub to use sandboxes." }))
    : Effect.succeed(user)

/** Execution never revives a stopped sandbox; metadata remains readable. */
export const requireRunningSandbox = (sandbox: Sandbox): Effect.Effect<void, HubTransportError> =>
  sandbox.status === "recovery-required"
    ? Effect.fail(new HubTransportError({ code: "sandbox_recovery_required", status: 409, message: recoveryMessage(sandbox) }))
    : sandbox.status === "stopping"
    ? Effect.fail(new HubTransportError({ code: "sandbox_stopping", status: 409, message: "Sandbox is stopping. Retry Stop to finish." }))
    : sandbox.status === "stopped"
    ? Effect.fail(new HubTransportError({ code: "sandbox_stopped", status: 409, message: "Sandbox is stopped. Open another sandbox to continue." }))
    : Effect.void

/**
 * Who may drive (write/exec/commit) a sandbox:
 * - `main` branch sandbox: maintainers only.
 * - Any forked or empty sandbox: its owner or a maintainer.
 */
export const canDriveSandbox = (user: User, sandbox: Sandbox): boolean => {
  if (sandbox.isMain) return isMaintainer(user)
  return sandbox.ownerId === user.id || isMaintainer(user)
}

export const requireDriveSandbox = (
  user: User,
  sandbox: Sandbox,
): Effect.Effect<void, ForbiddenError> =>
  canDriveSandbox(user, sandbox)
    ? Effect.void
    : Effect.fail(
      new ForbiddenError({
        code: sandbox.isMain ? "main_maintainer_only" : "sandbox_read_only",
        message: sandbox.isMain
          ? "Only maintainers can drive the main branch sandbox. Fork it to make changes."
          : "You have read-only access to this sandbox. Fork it to drive your own copy.",
      }),
    )

export const requireMaintainer = (
  user: User,
  action: string,
): Effect.Effect<void, ForbiddenError> =>
  isMaintainer(user)
    ? Effect.void
    : Effect.fail(
      new ForbiddenError({
        code: "maintainer_required",
        message: `Only maintainers can ${action}.`,
      }),
    )

export const checkSandboxCreateQuota = (
  user: User,
  quota: QuotaUsage,
): Effect.Effect<void, QuotaExceededError> => {
  if (isMaintainer(user) || quota.unlimited) return Effect.void
  if (quota.activeSandboxes >= quota.maxSandboxes) {
    return Effect.fail(
      new QuotaExceededError({
        metric: "activeSandboxes",
        current: quota.activeSandboxes,
        limit: quota.maxSandboxes,
        message: `Non-maintainer sandbox limit reached (${quota.activeSandboxes}/${quota.maxSandboxes}). Stop an existing sandbox to open another.`,
      }),
    )
  }
  if (quota.computeMinutesToday >= quota.maxComputeMinutesPerDay) {
    return Effect.fail(
      new QuotaExceededError({
        metric: "computeMinutesToday",
        current: quota.computeMinutesToday,
        limit: quota.maxComputeMinutesPerDay,
        message: `Daily compute limit reached (${quota.computeMinutesToday}/${quota.maxComputeMinutesPerDay} min).`,
      }),
    )
  }
  return Effect.void
}

export const checkForkQuota = (
  user: User,
  quota: QuotaUsage,
): Effect.Effect<void, QuotaExceededError> =>
  Effect.gen(function* () {
    if (isMaintainer(user) || quota.unlimited) return
    yield* checkSandboxCreateQuota(user, quota)
    if (quota.forksToday >= quota.maxForksPerDay) {
      return yield* Effect.fail(
        new QuotaExceededError({
          metric: "forksToday",
          current: quota.forksToday,
          limit: quota.maxForksPerDay,
          message: `Daily fork limit reached (${quota.forksToday}/${quota.maxForksPerDay}).`,
        }),
      )
    }
  })

export const checkGlobalSandboxCapacity = (
  activeGlobalSandboxes: number,
  maxGlobalActiveSandboxes: number = DEFAULT_MAX_GLOBAL_ACTIVE_SANDBOXES,
): Effect.Effect<void, HubTransportError> =>
  activeGlobalSandboxes >= maxGlobalActiveSandboxes
    ? Effect.fail(
      new HubTransportError({
        status: 503,
        code: "sandbox_capacity_reached",
        message: "Sandbox capacity is temporarily full. Stop an active sandbox or try again shortly.",
      }),
    )
    : Effect.void

export const buildQuotaUsage = (
  user: User,
  counters: {
    readonly activeSandboxes: number
    readonly forksToday: number
    readonly computeMinutesToday: number
  },
  limits: QuotaLimits = DEFAULT_QUOTA_LIMITS,
): QuotaUsage => ({
  activeSandboxes: counters.activeSandboxes,
  maxSandboxes: limits.maxSandboxes,
  forksToday: counters.forksToday,
  maxForksPerDay: limits.maxForksPerDay,
  computeMinutesToday: counters.computeMinutesToday,
  maxComputeMinutesPerDay: limits.maxComputeMinutesPerDay,
  unlimited: isMaintainer(user),
})
