/** Median of a list. The mean of the middle two when the length is even. */
export const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length / 2
  return (sorted[Math.floor(mid)] + sorted[Math.ceil(mid) - 1]) / 2
}

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length

const prng = (seed) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * A paired 95% interval for the mean milliseconds an arm waits beyond the warm machine. Whole repositories are drawn
 * again, because changes in one repository are not independent.
 */
const extraWait = (byRepo, name, seed) => {
  const random = prng(seed)
  const groups = byRepo.map((changes) => changes.map((c) => c.firstFailureMs[name] - c.firstFailureMs.warm))
  const draws = Array.from(
    { length: 5000 },
    () => mean(groups.flatMap(() => groups[Math.floor(random() * groups.length)]))
  ).sort((a, b) => a - b)
  return { meanMs: Math.round(mean(groups.flat())), low95Ms: Math.round(draws[125]), high95Ms: Math.round(draws[4874]) }
}

/** Pool every repository's changes and compare each arm with the warm machine. */
export const summarize = (results, seed) => {
  const changes = results.flatMap((result) => result.changes)
  const failing = changes.filter((change) => change.newlyFailing > 0)
  const byRepo = results.map((r) => r.changes.filter((c) => c.newlyFailing > 0)).filter((list) => list.length > 0)
  const names = Object.keys(changes[0].sameOrderAsWarm)
  const arms = Object.fromEntries(names.map((name) => {
    const waits = failing.map((change) => change.firstFailureMs[name])
    const against = (other) => ({
      sooner: failing.filter((c) => c.firstFailureMs[name] < c.firstFailureMs[other]).length,
      later: failing.filter((c) => c.firstFailureMs[name] > c.firstFailureMs[other]).length
    })
    return [name, {
      sameOrderAsWarm: changes.filter((change) => change.sameOrderAsWarm[name]).length,
      medianFirstFailureMs: median(waits),
      meanFirstFailureMs: Math.round(mean(waits)),
      extraWaitOverWarm: extraWait(byRepo, name, seed),
      versusWarm: against("warm"),
      versusFresh: against("fresh")
    }]
  }))
  return {
    changes: changes.length,
    changesWithNewFailure: failing.length,
    repositoriesWithNewFailure: byRepo.length,
    arms,
    repositories: results.map(({ changes: list, ...result }) => {
      const red = list.filter((change) => change.newlyFailing > 0)
      return {
        ...result,
        changes: list.length,
        changesWithNewFailure: red.length,
        ...(red.length === 0 ? {} : {
          medianFirstFailureMs: Object.fromEntries(
            names.map((name) => [name, median(red.map((change) => change.firstFailureMs[name]))])
          )
        })
      }
    })
  }
}
