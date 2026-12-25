/**
 * What a call may do to the tree, read from its flow declaration.
 *
 * Everything the speculation is allowed to do follows from one question asked
 * per call: can running it early, twice, or for nothing change anything a
 * person or a later call could see? Only a flow whose declaration (or whose
 * host, by name) answers "no" is a `read`. Everything else is a barrier.
 */
import type * as Descriptor from "@smthrs/registry/Descriptor"

/** How one call relates to the tree the run works on. */
export type Kind =
  /** Hermetic, writes nothing, asks no model: may run early. */
  | "read"
  /** Declares the paths it writes: always changes the tree. */
  | "write"
  /** Anything else, a shell command above all: may have changed the tree. */
  | "unknown"

/** What the host promises about its flows and its tree. */
export interface Policy {
  readonly flows: ReadonlyArray<Descriptor.FlowDescriptor>
  /**
   * Flows that only read a tree the host cannot measure.
   *
   * `StandardFlows.filesystem(…, { remote: true })` declares its reads
   * `irreversible`, so the tier alone cannot tell a remote `read` from a
   * remote send. The host that made that choice names the reads here.
   */
  readonly remoteReads?: ReadonlyArray<string> | undefined
  /**
   * Flows whose handler records something under the run's session, such as a
   * read that licenses a later edit. Never run early.
   */
  readonly sessionBound?: ReadonlyArray<string> | undefined
  /**
   * Nothing but this run writes the tree while the model is writing.
   *
   * Without it, a reading taken while the model was still writing is used only
   * when the host's own measurement shows the tree did not move meanwhile.
   */
  readonly exclusiveTree?: boolean | undefined
  /**
   * Whether `mutated` on this command's answer is a measurement of the tree
   * the run reads. Lets a reading that follows a still-running command start
   * early; it is used only if the command then reports `mutated: false`, and
   * only where the measurement covers the path (see {@link measured}). Omitted
   * says no: many hosts do not measure, and one that does measures the
   * directory the command ran in, which only the host can place.
   */
  readonly measuresTree?: ((input: unknown) => boolean) | undefined
  /**
   * Whether the run already holds the permission this reading needs.
   *
   * An early reading runs before the controller has checked the call and
   * before the host has authorized it, so this must answer from grants that
   * exist and never ask anybody. A call it turns down is simply not early.
   */
  readonly permitted: (flow: string, input: unknown) => boolean
  /** Early calls in flight at once. */
  readonly inFlight?: number | undefined
  /** Early calls one frame may start. */
  readonly perFrame?: number | undefined
}

/** Classifies every flow once, by name. An unlisted flow is `unknown`. */
export const kinds = (policy: Policy): ((flow: string) => Kind) => {
  const table = new Map<string, Kind>()
  for (const flow of policy.flows) {
    const { effects } = flow
    const paid = flow.model._tag === "Some" || flow.flows.length > 0
    const pure = effects.writes.length === 0 && effects.mode === "hermetic" && !paid &&
      (effects.tier === "sealed" || policy.remoteReads?.includes(flow.name) === true)
    table.set(
      flow.name,
      pure
        ? policy.sessionBound?.includes(flow.name) === true || !flow.modelInvocable ? "unknown" : "read"
        : effects.writes.length > 0 && effects.mode === "hermetic"
        ? "write"
        : "unknown"
    )
  }
  return (flow) => table.get(flow) ?? "unknown"
}

/** Whether a command, by its input, will say something about the tree the run reads. */
export const measuresTree = (policy: Policy, input: unknown): boolean =>
  policy.measuresTree?.(input) === true

/** Whether a settled command proved the tree still. */
export const heldStill = (policy: Policy, input: unknown, value: unknown): boolean =>
  measuresTree(policy, input) && (value as { readonly mutated?: unknown } | null)?.mutated === false

/**
 * Names the tree measurement leaves out: the directories and suffixes
 * `@smthrs/std/TreeFingerprint` prunes, as published in 1.0.0-rc.29, written
 * wider here on purpose. A command that rewrites only these reports
 * `mutated: false`, so a reading under one of them proves nothing.
 */
const unmeasuredDirectory =
  /^(\.[^/]*|node_modules|bower_components|vendor|venv|env|target|dist|build|out|coverage|__pycache__|site-packages)$/
const unmeasuredFile = /\.(pyc|pyo|pyd|so|o|a|dylib|class|egg-info)$/

/**
 * Whether `mutated: false` vouches for this reading.
 *
 * Only a `read` of one plain relative path qualifies. A search or a listing
 * walks directories the measurement prunes, and an absolute or climbing path
 * may lie outside the measured tree.
 */
export const measured = (flow: string, input: unknown): boolean => {
  if (flow !== "read" || typeof input !== "object" || input === null) return false
  const path = (input as { readonly path?: unknown }).path
  if (typeof path !== "string" || path.startsWith("/") || path.includes("\\")) return false
  const parts = path.split("/")
  return parts.every((part) => part !== ".." && !unmeasuredDirectory.test(part) && !unmeasuredFile.test(part))
}
