/**
 * Work visible during one baseline pass. Only the controller's counts and
 * ordinals reach a progress line, never a job name, command or its output.
 *
 * @since 1.0.0
 */

interface At {
  readonly job: number
  readonly step: "setup" | "cleanup" | number
  readonly since: number
}

/**
 * Track the oldest active step across parallel jobs. A retry and a new
 * commit each begin a fresh pass. Time is read by the replay and its CLI.
 *
 * @category progress
 * @since 1.0.0
 * @throws {never}
 */
export const baselineActivity = () => {
  const active = new Map<number, At>()
  let total = 0
  let finished = 0
  let blocked = 0
  return {
    /** @throws {never} */
    begin(jobs: number) {
      active.clear()
      total = jobs
      finished = 0
      blocked = 0
    },
    /** @throws {never} */
    at(job: number, step: At["step"], since: number) {
      active.set(job, { job, step, since })
    },
    /** @throws {never} */
    settle(job: number) {
      if (active.delete(job)) finished++
      else blocked++
    },
    /** @throws {never} */
    end() {
      total = 0
      active.clear()
    },
    /** @throws {never} */
    line(now: number) {
      if (total === 0) return ""
      const waiting = blocked === 0 ? "" : ` · ${blocked} blocked`
      const counts = `${finished}/${total} jobs finished${waiting} · ${active.size} active`
      let oldest: At | undefined
      for (const current of active.values()) {
        if (oldest === undefined || current.since < oldest.since) oldest = current
      }
      if (oldest === undefined) return counts
      const step = typeof oldest.step === "number" ? `step ${oldest.step}` : oldest.step
      const seconds = Math.max(0, Math.floor((now - oldest.since) / 1000))
      return `${counts} · job ${oldest.job} ${step} for ${seconds}s`
    }
  }
}

/**
 * A replay's optional progress sink, scoped to the invoking CLI.
 *
 * @category models
 * @since 1.0.0
 */
export type BaselineActivity = ReturnType<typeof baselineActivity>
