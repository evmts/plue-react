/**
 * Progress of a command owned by the host. Observe both output streams with
 * touching, then race exit against measured inactivity with exitOrStall.
 * Ownership and final cleanup remain with the caller's process scope.
 * @since 1.0.0
 */

export * from "./internal/CpuWatch.vibe"
export * from "./internal/Stall.vibe"

export {
  type CpuMeter,
  cpuMsOf,
  fromPs,
  fromStat,
  meterOf,
  observe,
  type ProcessEntry,
  type ProcessTree,
  stallSample,
  treeOf,
  workOver
} from "@smthrs/kernel/ProcessObservation"
