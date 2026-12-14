/** Decode the entire zembed boundary before enqueuing a Smithers operation.
 * @since 1.0.0-rc.24
 */

import { Schema } from "effect"
import type { Runtime } from "zembed"
import * as protocol from "./realmProtocol.ts"

const request = Schema.decodeUnknownSync(Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String]))
const json = Schema.decodeUnknownSync(Schema.Json)
const invocation = (event: Extract<Runtime.Call, { type: "tool" }>) => {
  if (event.name === "checkpoint") return { kind: "checkpoint" as const, flow: protocol.checkpointFlow, input: null }
  if (event.name !== "flow" || typeof event.input !== "string") throw new Error("Unexpected zembed request")
  const [flow, input, at, declared] = request(JSON.parse(event.input))
  if (
    flow.length > protocol.callFlowUnits || input.length > protocol.callInputUnits || at.length > protocol.callAtUnits
  ) {
    throw new Error("Oversized zembed request")
  }
  return {
    kind: "call" as const,
    flow,
    input: json(JSON.parse(input)),
    at: protocol.decodedAt(at),
    declared: declared === "declared"
  }
}

/** Validate reports before any host effect.
 * @private
 * @since 1.0.0-rc.24
 */
export const decode = (event: Runtime.CellEvent, sealed: boolean) => {
  if (event.type === "tool" && !sealed) return { kind: "request" as const, id: event.id, call: invocation(event) }
  if (event.type !== "text") throw new Error("Unexpected zembed event")
  const at = event.text.indexOf(":")
  const kind = event.text.slice(0, at)
  const encoded = event.text.slice(at + 1)
  if (kind === "print") return { kind, encoded } as const
  if (encoded.length > protocol.intentPayloadUnits) throw new Error("Oversized intent")
  if (kind !== "done" && kind !== "park" && kind !== "justify") throw new Error("Unexpected zembed output")
  return { kind, value: json(JSON.parse(encoded)) } as const
}

/** Treat an incomplete reading as a closed memory gate.
 * @private
 * @since 1.0.0-rc.24
 */
export const measure = (event: Runtime.CellEvent | undefined) =>
  event?.type === "text" && event.text.length <= protocol.probeUnits
    ? protocol.decodeProbe(JSON.parse(event.text))
    : { partial: true, partialRoot: "unknown", partialBytes: 0, bytes: 0, names: [] } as const
