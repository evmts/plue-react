import { Schema } from "effect"

export const Dimension = Schema.Struct({
  pass: Schema.Boolean,
  reason: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed())
})

// Keep the model's structured output contract as strict as the local decoder.
// An extra "safety_note" otherwise turns a valid evaluation into a schema error.
export function judgeFormat(scores: Schema.Top) {
  return JSON.stringify(
    Schema.toJsonSchemaDocument(scores).schema,
    (key, value) => key === "additionalProperties" ? false : value
  )
}
