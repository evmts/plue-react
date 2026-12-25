import * as Schema from "effect/Schema"
import { RunRequest } from "../contract.ts"

/**
 * The one message the page sends its worker. The worker answers with `RunEvent`s:
 * everything after `started`, which the page says itself.
 */
export const Start = Schema.Struct({
  request: RunRequest,
  steps: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})
export type Start = typeof Start.Type
