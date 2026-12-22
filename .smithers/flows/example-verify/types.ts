import * as Schema from "effect/Schema"

const SafeId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/))
const RelPath = Schema.String.check(Schema.isPattern(/^(?!\/)(?!.*\.\.\/)[\w./-]+$/))

const PolicySchema = Schema.Struct({
  manual: Schema.optionalKey(Schema.Boolean),
  everyMs: Schema.optionalKey(Schema.Number),
  changePaths: Schema.optionalKey(Schema.Array(RelPath))
})

const StatusCheckSchema = Schema.Struct({
  expected: Schema.Number,
  operator: Schema.Literals(["eq", "lt", "gt", "gte", "lte"])
})

const CheckpointSchema = Schema.Struct({
  label: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
  waitFor: Schema.String,
  clip: Schema.optionalKey(Schema.Struct({
    x: Schema.Number,
    y: Schema.Number,
    width: Schema.Number,
    height: Schema.Number
  })),
  selector: Schema.optionalKey(Schema.String),
  delayMs: Schema.optionalKey(Schema.Number)
})

const RedactRuleSchema = Schema.Struct({
  type: Schema.Literals(["header", "body", "nested"]),
  name: Schema.String
})

const TerminalExampleSchema = Schema.Struct({
  kind: Schema.Literals(["terminal"]),
  id: SafeId,
  title: Schema.String,
  tape: RelPath,
  width: Schema.optionalKey(Schema.Number),
  height: Schema.optionalKey(Schema.Number),
  docPaths: Schema.optionalKey(Schema.Array(RelPath)),
  docAssertions: Schema.optionalKey(Schema.Array(Schema.String)),
  policy: PolicySchema
})

const UIExampleSchema = Schema.Struct({
  kind: Schema.Literals(["ui"]),
  id: SafeId,
  title: Schema.String,
  htmlFile: RelPath,
  viewportWidth: Schema.optionalKey(Schema.Number),
  viewportHeight: Schema.optionalKey(Schema.Number),
  checkpoints: Schema.Array(CheckpointSchema),
  mask: Schema.optionalKey(Schema.Array(Schema.String)),
  docPaths: Schema.optionalKey(Schema.Array(RelPath)),
  docAssertions: Schema.optionalKey(Schema.Array(Schema.String)),
  policy: PolicySchema
})

const APIExampleSchema = Schema.Struct({
  kind: Schema.Literals(["api"]),
  id: SafeId,
  title: Schema.String,
  setup: RelPath,
  method: Schema.Literals(["GET", "POST", "PUT", "DELETE", "PATCH"]),
  path: Schema.String,
  status: Schema.optionalKey(StatusCheckSchema),
  responseFields: Schema.optionalKey(Schema.Array(Schema.String)),
  responseSchema: Schema.optionalKey(Schema.String),
  redact: Schema.optionalKey(Schema.Array(RedactRuleSchema)),
  docPaths: Schema.optionalKey(Schema.Array(RelPath)),
  docAssertions: Schema.optionalKey(Schema.Array(Schema.String)),
  policy: PolicySchema
})

const ExampleConfigSchema = Schema.Union([TerminalExampleSchema, UIExampleSchema, APIExampleSchema])

const ManifestSchema = Schema.Struct({
  version: Schema.Literals([1]),
  examples: Schema.Array(ExampleConfigSchema)
})

type ExampleConfig = typeof ExampleConfigSchema.Type
type TerminalExample = typeof TerminalExampleSchema.Type
type UIExample = typeof UIExampleSchema.Type
type APIExample = typeof APIExampleSchema.Type
type Manifest = typeof ManifestSchema.Type
type Policy = typeof PolicySchema.Type

type VerifyOptions = {
  root: string
  manifestPath: string
  outputDir: string
  force: boolean
  tick: boolean
  only: ReadonlyArray<string> | undefined
}

type DriftEntry = { file: string; assertion: string; found: boolean }

type CapturedResult = {
  status: "captured"
  id: string
  revision: string
  capturedAt: string
  inputHash: string
  artifactDigest: string
  observations: ReadonlyArray<string>
  drift: ReadonlyArray<DriftEntry>
}
type ReusedResult = {
  status: "reused"
  id: string
  revision: string
  capturedAt: string
  inputHash: string
  artifactDigest: string
  observations: ReadonlyArray<string>
  drift: ReadonlyArray<DriftEntry>
}
type SkippedResult = { status: "skipped"; id: string; reason: string }
type FailedResult = { status: "failed"; id: string; error: string }
type BlockedResult = { status: "blocked"; id: string; reason: string }

type ExampleResult = CapturedResult | ReusedResult | SkippedResult | FailedResult | BlockedResult

type StoredEntry = {
  revision: string
  capturedAt: string
  inputHash: string
  artifactDigest: string
  observations: ReadonlyArray<string>
  drift: ReadonlyArray<DriftEntry>
}

class SafeFailure extends Error {}

export type {
  APIExample,
  BlockedResult,
  CapturedResult,
  DriftEntry,
  ExampleConfig,
  ExampleResult,
  FailedResult,
  Manifest,
  Policy,
  ReusedResult,
  SkippedResult,
  StoredEntry,
  TerminalExample,
  UIExample,
  VerifyOptions
}
export { ManifestSchema, SafeFailure, SafeId }
