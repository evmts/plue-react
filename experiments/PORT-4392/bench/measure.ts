/** Interleaved timing. Wall time moves with the machine's load, so CPU time is kept beside it. */
import { loadavg } from "node:os"

export interface Cost {
  readonly wall: number
  readonly cpu: number
}
export const timed = async <A>(run: () => Promise<A>): Promise<{ readonly value: A; readonly cost: Cost }> => {
  const before = process.cpuUsage()
  const started = performance.now()
  const value = await run()
  const wall = performance.now() - started
  const used = process.cpuUsage(before)
  return { value, cost: { wall, cpu: (used.user + used.system) / 1000 } }
}
export const at = (values: ReadonlyArray<number>, share: number): number =>
  [...values].sort((left, right) => left - right)[Math.min(values.length - 1, Math.floor(values.length * share))]!
export const spread = (costs: ReadonlyArray<Cost>): string => {
  const wall = costs.map((cost) => cost.wall)
  const cpu = costs.map((cost) => cost.cpu)
  const show = (values: ReadonlyArray<number>, share: number): string => {
    const value = at(values, share)
    return value < 10 ? value.toFixed(1) : value.toFixed(0)
  }
  return `${show(wall, 0.5)} (${show(wall, 0)}-${show(wall, 1)}), cpu ${show(cpu, 0.5)}, n=${costs.length}`
}
export const load = (): string => `load ${loadavg().map((value) => value.toFixed(1)).join(" ")}`
