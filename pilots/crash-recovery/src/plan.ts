/** The fixed trial plan. Pure data, so every arm runs exactly the same 300 cases. */
export const boundaries = [
  /** Approved, but the send step was never dispatched. */
  "before-dispatch",
  /** The engine recorded the dispatch; no request left the process. */
  "before-send",
  /** The provider accepted the request and applies it after the client is dead. */
  "in-flight",
  /** The provider applied it; the reply never arrived. */
  "applied-no-reply",
  /** The reply arrived; the engine never recorded it. */
  "reply-before-record",
  /** The engine recorded the result; the flow had not finished. */
  "after-record"
] as const
export type Boundary = typeof boundaries[number]

/** `lookup` finds by key but does not enforce it. `opaque` does neither. `enforces-key` does both. */
export type Provider = "enforces-key" | "lookup" | "opaque"
export const arms = ["baseline", "current", "candidate"] as const
export type Arm = typeof arms[number]

export type Decision =
  | { readonly _tag: "completed"; readonly receipt: string }
  | { readonly _tag: "stopped" }
  | { readonly _tag: "error"; readonly detail: string }

export interface Trial {
  readonly id: number
  readonly boundary: Boundary
  readonly provider: Provider
  /**
   * When an in-flight write lands: `early`, before recovery starts, or `late`,
   * `landAfterMs` after recovery first contacts the provider. Always within the bound.
   */
  readonly landing: "early" | "late"
  readonly landAfterMs: number
}

const perBoundary: ReadonlyArray<readonly [Provider, number]> = [["lookup", 20], ["enforces-key", 15], ["opaque", 15]]

/** 6 boundaries x 50 cases. Landing times come from a fixed arithmetic sequence, not a random source. */
export const trials: ReadonlyArray<Trial> = boundaries.flatMap((boundary, b) =>
  perBoundary.flatMap(([provider, count]) => Array.from({ length: count }, (_, i) => ({ provider, i }))).map(
    ({ i, provider }, n) => ({
      id: b * 50 + n,
      boundary,
      provider,
      landing: i % 2 === 0 ? "early" as const : "late" as const,
      landAfterMs: 20 + (n * 37) % 180
    })
  )
)

/** The provider's evidence cannot say what happened: no key, no lookup, and the send may have started. */
export const isUnresolvable = (trial: Trial) =>
  trial.provider === "opaque" && trial.boundary !== "before-dispatch" && trial.boundary !== "after-record"
export const isLookupCapable = (trial: Trial) => trial.provider !== "opaque"
