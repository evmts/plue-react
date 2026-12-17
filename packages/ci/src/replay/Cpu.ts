/**
 * Replay-specific aggregation of process CPU samples.
 *
 * @since 1.0.0
 */

export { type CpuMeter, cpuMsOf, meterOf, observe } from "@smthrs/platform-node/ProcessProgress"

/**
 * The CPU time of the steps of one run, added up as each ends. `seen` says
 * whether any of them could be read.
 *
 * @category models
 * @since 0.1.0
 */
export interface CpuBucket {
  ms: number
  seen: boolean
}

/**
 * Starts counting the tree under a process, and gives what is called when
 * that process has ended.
 *
 * @category models
 * @since 0.1.0
 */
export type Count = (pid: number) => () => void

/**
 * Counts nothing.
 *
 * @throws {never}
 * @category constructors
 * @since 0.1.0
 */
export const uncounted: Count = () => () => undefined

/**
 * Adds what one step was seen to use to its run's bucket. A step whose
 * processes could not be read adds nothing.
 *
 * @throws {never}
 * @category accessors
 * @since 0.1.0
 */
export const addTo = (bucket: CpuBucket, ms: number | undefined): void => {
  if (ms === undefined) return
  bucket.ms += ms
  bucket.seen = true
}

/**
 * What a run's steps used, or `undefined` when none of them could be read.
 *
 * @throws {never}
 * @category accessors
 * @since 0.1.0
 */
export const usedBy = (bucket: CpuBucket): number | undefined => bucket.seen ? bucket.ms : undefined
