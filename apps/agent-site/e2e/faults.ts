import type { Worker } from "@playwright/test"
import { expect } from "@playwright/test"
import type { Playground } from "./playground.ts"

/** The worker of the run in progress. */
export const runWorker = async (playground: Playground): Promise<Worker> => {
  await expect.poll(() => playground.page.workers().length, { message: "the run's worker" }).toBeGreaterThan(0)
  const worker = playground.page.workers().at(-1)
  if (worker === undefined) throw new Error("no worker")
  return worker
}

type Fault = "hang" | "crash"

/** Makes `worker` post its run's first event and then break. */
const breakAfterFirstEvent = (worker: Worker, fault: Fault): Promise<void> =>
  worker.evaluate((fault) => {
    const post = self.postMessage.bind(self)
    let posted = false
    self.postMessage = (message: unknown) => {
      if (posted) return
      posted = true
      post(message)
      setTimeout(() => {
        if (fault === "crash") throw new Error("injected crash")
        for (;;) { /* hold the thread */ }
      })
    }
  }, fault)

/**
 * Starts a demo run whose worker breaks right after the page shows its first event, so the run is in the middle and can't
 * reach its end. The scripted run is over in milliseconds once it speaks; this makes "the middle" a place a test can stand.
 *
 * - `hang` holds the worker's thread for good, as a runaway script does.
 * - `crash` throws outside any handler, as a bug in the worker does.
 */
export const startAndBreak = async (playground: Playground, fault: Fault): Promise<void> => {
  // The first run's worker loads with the page and waits. A later run opens its own, and takes far longer to load than this.
  const waiting = playground.page.workers().at(-1)
  if (waiting !== undefined) await breakAfterFirstEvent(waiting, fault)
  await playground.start.click()
  if (waiting === undefined) await breakAfterFirstEvent(await runWorker(playground), fault)
  // The prompt is in the log before a run; the first paragraph is the run's own.
  await expect(playground.log.getByRole("paragraph").first()).toBeVisible()
  if (fault === "hang") await playground.expectState("running")
}
