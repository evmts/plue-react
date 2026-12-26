/**
 * Validate Electric wire batches before the client adopts their offset.
 *
 * @since 0.1.0
 */

import * as Schema from "effect/Schema"

// Electric's public guards assume a Message already; `isChangeMessage` only checks for a `key`.
// Validate the wire envelope before the client can adopt the response's offset. Row column types are decoded later.
const record = Schema.Record(Schema.String, Schema.Unknown)
const strings = Schema.Array(Schema.String)
const unsignedInteger = Schema.String.check(Schema.isPattern(/^[0-9]+$/))
const changeMessage = Schema.is(Schema.Struct({
  key: Schema.String,
  value: record,
  old_value: Schema.optionalKey(record),
  headers: Schema.Struct({
    // Schema.Struct allows extra metadata, but a change cannot also move a cursor or a shape.
    control: Schema.optionalKey(Schema.Never),
    event: Schema.optionalKey(Schema.Never),
    operation: Schema.Literals(["insert", "update", "delete"]),
    txids: Schema.optionalKey(Schema.Array(Schema.Natural)),
    lsn: Schema.optionalKey(unsignedInteger),
    tags: Schema.optionalKey(strings),
    removed_tags: Schema.optionalKey(strings),
    active_conditions: Schema.optionalKey(Schema.Array(Schema.Boolean))
  })
}))
const controlMessage = Schema.is(Schema.Union([
  Schema.Struct({
    headers: Schema.Struct({
      control: Schema.Literals(["up-to-date", "must-refetch"]),
      global_last_seen_lsn: Schema.optionalKey(unsignedInteger)
    })
  }),
  Schema.Struct({
    headers: Schema.Struct({
      control: Schema.Literal("snapshot-end"),
      xmin: unsignedInteger,
      xmax: unsignedInteger,
      xip_list: Schema.Array(unsignedInteger)
    })
  }),
  Schema.Struct({ headers: Schema.Struct({ control: Schema.Literal("subset-end") }) })
]))
const eventMessage = Schema.is(Schema.Struct({
  headers: Schema.Struct({
    event: Schema.Literals(["move-out", "move-in"]),
    patterns: Schema.Array(Schema.Struct({ pos: Schema.Natural, value: Schema.String }))
  })
}))
const isRecord = Schema.is(record)

/**
 * The same envelope check for the guarded proxy and the receiving client.
 *
 * @private
 * @since 0.2.0
 */
export const isMessage = (message: unknown): message is Record<string, unknown> => {
  if (!isRecord(message) || !isRecord(message.headers)) return false
  if ("key" in message || "operation" in message.headers) return changeMessage(message)
  return "control" in message.headers ? !("event" in message.headers) && controlMessage(message) : eventMessage(message)
}

// A progressive snapshot has its own transaction boundaries and carries changes in data, not a log cursor.
const isSnapshot = Schema.is(Schema.Struct({
  metadata: Schema.Struct({
    xmin: unsignedInteger,
    xmax: unsignedInteger,
    xip_list: Schema.Array(unsignedInteger),
    snapshot_mark: Schema.optionalKey(Schema.Union([Schema.Natural, unsignedInteger]))
  }),
  data: Schema.Array(record)
}))

/**
 * Count changes in a whole batch; refuse any invalid message or incomplete JSON.
 *
 * @private
 * @since 0.1.0
 */
export const rowsIn = (body: string | ArrayBuffer, subset = false): number | undefined => {
  try {
    const text = typeof body === "string" ? body : new TextDecoder("utf-8", { fatal: true }).decode(body)
    const batch: unknown = JSON.parse(text)
    if (subset) return isSnapshot(batch) && batch.data.every(changeMessage) ? batch.data.length : undefined
    if (!Array.isArray(batch)) return undefined
    let rows = 0
    for (const message of batch) {
      if (!isMessage(message)) return undefined
      if ("key" in message) rows++
    }
    return rows
  } catch {
    return undefined
  }
}
