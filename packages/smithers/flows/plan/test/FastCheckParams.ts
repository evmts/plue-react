import * as FastCheck from "fast-check"

/**
 * Shared FastCheck parameters for the plan property suites: `FC_NUM_RUNS` and
 * `FC_SEED` override the per-suite defaults, and an interrupt past the time
 * limit fails the run instead of shrinking it away.
 */
export const params = (
  defaultRuns: number,
  defaultSeed?: number
): {
  readonly numRuns: number
  readonly seed?: number
  readonly plugins: Array<FastCheck.UniversalPlugin>
} => ({
  numRuns: Number(process.env.FC_NUM_RUNS ?? defaultRuns),
  ...(process.env.FC_SEED === undefined
    ? defaultSeed === undefined ? {} : { seed: defaultSeed }
    : { seed: Number(process.env.FC_SEED) }),
  plugins: [FastCheck.interruptAfterTimeLimit(20_000, { failOnInterrupt: true })]
} satisfies FastCheck.Parameters<unknown>)
