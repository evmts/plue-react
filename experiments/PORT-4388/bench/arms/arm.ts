/** What every side of the comparison is: one plugin view over the same live query. */
import type { Run } from "../rows.ts"

/** The host's `Host.Live`, over runs. */
export interface LiveRuns {
  readonly current: () => ReadonlyArray<Run>
  readonly subscribe: (listener: () => void) => () => void
}

/** One side. */
export interface Arm {
  readonly mount: (into: HTMLElement, live: LiveRuns, now: number) => Promise<void> | void
  /** Types into the view's search. */
  readonly search?: (text: string) => void
  /** Makes the plugin's own code loop forever. */
  readonly hang?: () => void
}

declare global {
  var arm: Arm
}
