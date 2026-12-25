/** What is measured and how it is judged. Fixed before the decision run. */

export interface Case {
  readonly name: string
  /** Worker time between receiving the action and drawing. */
  readonly workerDelay: number
  /** Main-thread time held in the click handler, after the worker has the message. */
  readonly blockAfterPost: number
  /** Main-thread time held around the input, so the click itself waits. */
  readonly blockBeforeInput: number
  /** Whether the click also repaints something on the main thread. */
  readonly mainPaint: boolean
  /** Primary cases feed the decision; the others are reported only. */
  readonly primary: boolean
}

const make = (name: string, fields: Partial<Case>): Case => ({
  name,
  workerDelay: 0,
  blockAfterPost: 0,
  blockBeforeInput: 0,
  mainPaint: false,
  primary: true,
  ...fields
})

export const cases: ReadonlyArray<Case> = [
  make("worker-0", {}),
  make("worker-50", { workerDelay: 50 }),
  make("worker-100", { workerDelay: 100 }),
  make("worker-200", { workerDelay: 200 }),
  make("main-blocked", { blockAfterPost: 200 }),
  make("input-blocked", { blockBeforeInput: 200, primary: false }),
  make("worker-200-main-paint", { workerDelay: 200, mainPaint: true, primary: false })
]

export const repeats = 3
export const interactions = 200
export const viewport = { width: 160, height: 128 }

/** Candidate probe endpoints, all read in the worker. */
export const estimators = ["drawnAt", "firstFrame", "firstCallback", "secondFrame", "secondCallback"] as const
export type Estimator = (typeof estimators)[number]

/**
 * Chosen on a separate calibration run, before the decision run: the frame timestamp of the second
 * animation frame after drawing had the smallest worst-case error against both ground truths.
 */
export const chosenEstimator: Estimator = "secondFrame"

/**
 * Two readings of the same captured frame. `capturedAt` is the compositor's frame timestamp, which is a
 * scheduled time and shares its clock with the worker's animation frames. `receivedAt` is when the driver
 * got the pixels, on the driver's clock. The probe has to agree with both.
 */
export const truths = ["capturedAt", "receivedAt"] as const
export type Truth = (typeof truths)[number]

/** Go and kill numbers come from the brief. The stability limits are this pilot's own. */
export const thresholds = {
  probeErrorMs: 16.7,
  probeShare: 0.95,
  goMissedMs: 100,
  killReflectedShare: 0.8,
  stableCapturedShare: 0.99,
  stableMedianSpreadMs: 16.7,
  stableDelayErrorMs: 16.7
} as const

/** Runs one repeat at a time, starting each at a different case so drift does not favour one. */
export const schedule = (): ReadonlyArray<{ readonly case: string; readonly repeat: number }> =>
  Array.from({ length: repeats }, (_, repeat) =>
    cases.map((_, index) => ({
      case: cases[(index + repeat * 2) % cases.length]!.name,
      repeat
    }))).flat()

export const seed = 70
