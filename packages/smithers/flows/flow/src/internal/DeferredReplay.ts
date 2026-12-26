/** @since 1.0.0 */

import * as Cause from "effect/Cause"
import * as Exit from "effect/Exit"
import type { FlowInstance } from "../FlowRuntime/FlowInstance.ts"

/** Restores the terminal classification shared by every deferred replay.
 * @private
 * @since 1.0.0
 */
export const replayExit = <A, E>(instance: FlowInstance["Service"], value: Exit.Exit<A, E>): Exit.Exit<A, E> => {
  // A recorded interruption is a durable *outcome*, not a request to
  // suspend: mark the instance interrupted before re-raising so
  // `Flow.intoResult` classifies the interrupt-only cause as a `Complete`
  // failure. Without this the driver mistakes the cause for an external
  // suspension interrupt, aborts without a terminal transition, and the
  // run spins in the suspended-retry loop forever.
  if (Exit.isFailure(value) && Cause.hasInterruptsOnly(value.cause)) {
    instance.interrupted = true
  }
  return value
}
