/**
 * Flow 1: Extract commitments from incoming chat messages.
 *
 * Heuristic per-message extraction with canonical deduplication, explicit
 * supersession and cancellation. Bounded cost: no model calls.
 * Replay-safe via message id ledger and durable engine idempotency.
 *
 * Library catalog entries:
 * - `@smthrs/flow`: Flow.make, Action.make
 * - `@smthrs/plan`: Node.capture
 * - `effect`: Schema, Effect
 */
import { Action, Fault, Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Schema } from "effect"
import { applyExtraction, extractFromMessage } from "./extract.ts"
import { defaultStorePath, loadFile, MAX_MESSAGE_TEXT, saveFile, withLock } from "./store.ts"

const implementationVersion = "commitment-extract/v3"

export const Request = Schema.Struct({
  message: Schema.Struct({
    role: Schema.Literals(["user", "agent"]),
    text: Schema.String,
    messageId: Schema.String,
    timestamp: Schema.String,
    context: Schema.optional(Schema.String)
  })
})
export type Request = typeof Request.Type

export const ExtractResult = Schema.Struct({
  added: Schema.Array(Schema.String),
  cancelled: Schema.Array(Schema.String),
  superseded: Schema.Array(Schema.String),
  total: Schema.Int
})

export class ExtractFailed extends Schema.TaggedError<ExtractFailed>()("commitment/ExtractFailed", {
  message: Schema.String
}) {}

// The stored error has no retry code. Ask for input or store repair before replay.
Fault.register("commitment/ExtractFailed", "user")

export const Extract = Action.make("commitment-extract/run", {
  implementationVersion,
  payload: Request,
  success: ExtractResult,
  error: ExtractFailed,
  nondeterministic: true
})

export const layer = Extract.toLayer(
  ({ message }) =>
    Effect.try({
      try: () => {
        if (message.text.length > MAX_MESSAGE_TEXT) {
          throw new Error(`Message text exceeds ${MAX_MESSAGE_TEXT} bytes`)
        }
        const path = defaultStorePath()
        return withLock(path, () => {
          const existing = loadFile(path)
          const ctx = message.context ?? ""
          const msgKey = JSON.stringify([ctx, message.role, message.messageId])
          const extraction = extractFromMessage(message)
          if (extraction.commitments.length === 0 && extraction.cancellations.length === 0) {
            if (existing.processedMessages.includes(msgKey)) {
              return {
                added: [] as Array<string>,
                cancelled: [] as Array<string>,
                superseded: [] as Array<string>,
                total: existing.commitments.length
              }
            }
            const msgs = [...existing.processedMessages, msgKey]
            const updated = { ...existing, processedMessages: msgs.length > 1000 ? msgs.slice(-500) : msgs }
            saveFile(path, updated)
            return {
              added: [] as Array<string>,
              cancelled: [] as Array<string>,
              superseded: [] as Array<string>,
              total: existing.commitments.length
            }
          }
          const { file, added, cancelled, superseded } = applyExtraction(existing, extraction, message)
          saveFile(path, file)
          return { added, cancelled, superseded, total: file.commitments.length }
        })
      },
      catch: (error) => new ExtractFailed({ message: String(error) })
    }),
  { implementationVersion }
)

export const ingestMessage = (
  message: { role: "user" | "agent"; text: string; messageId: string; timestamp: string; context?: string },
  launch: (payload: Request) => void
): void => {
  launch({ message })
}

export default Flow.make("commitment-extract", {
  description: "Extract commitments from a chat message and persist deduplicated records.",
  capabilities: ["fs:read:.flows/commitments.json", "fs:write:.flows/commitments.json"],
  effects: {
    reads: [".flows/commitments.json"],
    writes: [".flows/commitments.json"],
    mode: "expected",
    onConflict: "serialize",
    tier: "compensable"
  },
  modelInvocable: false,
  payload: Request,
  success: ExtractResult,
  error: ExtractFailed,
  body: Node.capture({ implementationVersion }, (input) => Extract.call(input))
})
