/** Portable VibeLang syntax plugin and durable Code Mode adapter for workspace-v1.
 * @since 1.0.0-rc.24
 */

import * as Digest from "@smthrs/core/Digest"
import * as CanonicalJson from "@smthrs/model/CanonicalJson"
import type * as Descriptor from "@smthrs/registry/Descriptor"
import { Effect, Result, Schema } from "effect"
import * as Cell from "../Cell.ts"
import * as CellValidation from "../CellValidation.ts"
import type * as EngineLike from "../EngineLike.ts"
import { HarnessError } from "../HarnessError.ts"

const name = "workspace-v1"
const flow = "sandbox/read"
const example = "read \"README.md\" as file\nfinish file.content"
const fallback = "finish \"No readable file is available.\""
const limit = 8192

const reader = (flows: ReadonlyArray<Descriptor.FlowDescriptor>) => new Map(flows.map((d) => [d.name, d])).get(flow)

const available = (d: Descriptor.FlowDescriptor | undefined) =>
  d !== undefined && d.modelInvocable && d.effects.writes.length === 0

/** Describe only syntax usable with this frame's catalog.
 * @private
 * @since 1.0.0-rc.24
 */
export const teaching = (flows: ReadonlyArray<Descriptor.FlowDescriptor>) => {
  const read = available(reader(flows))
  const text = [
    "Reply with exactly one workspace-v1 fenced block and no other text. No JavaScript.",
    "Use JSON double-quoted strings. Maximum 8192 UTF-8 bytes. Finish with a string literal.",
    ...read ?
      [
        "Alternatively read one workspace-relative file and finish with its content, path, bytes or truncated field.",
        "Use the same name on both lines. The read is subject to host permissions."
      ] :
      [],
    "```workspace-v1",
    read ? example : fallback,
    "```"
  ].join("\n")
  return { text, digest: Digest.digest(text) }
}

const problem = (start: number, message: string) => ({
  edits: [],
  diagnostics: [{ start, length: 1, message }]
})

const literal = (text: string): string | undefined => {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === "string" ? value : undefined
  } catch {
    return undefined
  }
}

// Match the entire program. Only serialized strings and a closed set of property names
// reach the emitter. The authored binding is a symbol in this grammar, never JS source.
const transform = (source: string, read: boolean) => {
  if (new TextEncoder().encode(source).length > limit) return problem(0, "Program exceeds 8192 UTF-8 bytes.")
  const lines = source.trimEnd().split("\n")
  const first = lines[0]!.trim()
  const complete = (text: string) => ({ edits: [{ start: 0, end: source.length, text }], diagnostics: [] })
  if (lines.length === 1 && first.startsWith("finish ")) {
    const value = literal(first.slice(7))
    if (value !== undefined) return complete("ctx.done(" + JSON.stringify(value) + ")")
  }
  if (!read) return problem(0, "No read flow is available. Expected " + fallback)
  const declaration = /^read (".*") as ([A-Za-z_][A-Za-z_0-9]*)$/.exec(first)
  if (!declaration) return problem(0, "Expected " + example)
  const path = literal(declaration[1]!)
  if (
    !path || /[\\:]/.test(path) || Array.from(path).some((c) => c.charCodeAt(0) < 32) ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    return problem(source.indexOf("read") + 5, "Expected a relative path such as \"docs/guide.md\".")
  }
  const offset = lines[0]!.length + 1
  const finish = /^finish +([A-Za-z_][A-Za-z_0-9]*)\.(content|path|bytes|truncated)$/.exec(lines[1]?.trim() ?? "")
  if (!finish || finish[1] !== declaration[2]) return problem(offset, "Expected finish " + declaration[2] + ".content")
  if (lines.length > 2) return problem(offset + lines[1]!.length + 1, "End the program after finish.")
  return complete([
    "var workspaceFile = await ctx.call(\"sandbox/read\", " + JSON.stringify({ path }) + ")",
    "if (workspaceFile.ok === false) throw Error(workspaceFile.error.message)",
    "ctx.done(workspaceFile." + finish[2] + ")"
  ].join("\n"))
}

/** VibeLang LanguagePlugin. The harness invokes the same transform with its narrowed catalog.
 * @private
 * @since 1.0.0-rc.24
 */
export const plugin = {
  name,
  forms: ["read", "finish"],
  transform: ({ source }: { source: string }) => transform(source, true)
}

const Artifact = Schema.Struct({
  source: Schema.String,
  compiler: Schema.String,
  catalog: Schema.String,
  engine: Schema.String,
  program: Schema.String,
  diagnostic: Schema.String,
  digest: Schema.String
})

const hash = (value: unknown) => Digest.digest(CanonicalJson.stringify(value))

const compile = (source: string, read: boolean) => {
  const fenced = /^```workspace-v1\r?\n([\s\S]*?)\r?\n```$/.exec(source.trim())
  if (!fenced) return { program: "", diagnostic: "Expected exactly one workspace-v1 fenced block." }
  const body = fenced[1]!
  const result = transform(body, read)
  const issue = result.diagnostics[0]
  if (issue) {
    const before = body.slice(0, issue.start)
    const line = before.split("\n").length + Number(issue.start > body.length)
    const column = issue.start > body.length ? 1 : issue.start - before.lastIndexOf("\n")
    return { program: "", diagnostic: "workspace-v1 line " + line + ", column " + column + ". " + issue.message }
  }
  const validation = CellValidation.validate(Cell.source(result.edits[0]!.text))
  return validation.rejected === undefined
    ? { program: validation.compiled, diagnostic: "" }
    : { program: "", diagnostic: validation.rejected.message }
}

/** Record the validated program once per model attempt and bind it to the original answer.
 * @private
 * @since 1.0.0-rc.24
 */
export const produce = (
  source: string,
  flows: ReadonlyArray<Descriptor.FlowDescriptor>,
  binding: string | undefined,
  engine: EngineLike.EngineLike,
  identity: EngineLike.BoundaryIdentity
) =>
  Effect.gen(function*() {
    const descriptor = reader(flows)
    const catalog = available(descriptor) ? Cell.declarationDigest(descriptor!) : "none"
    const compiler = "workspace-v1@1"
    if (!binding) {
      return yield* new HarnessError({
        code: "incompatible_journal",
        message: "workspace-v1 requires a stable sandbox engineId."
      })
    }
    const runtime = binding
    // The key is independent of the compiler output. A changed compiler or catalog must
    // find the existing artifact and refuse drift before opening a new call boundary.
    const artifact = yield* engine.record({
      name: "workspace-program",
      identity,
      success: Artifact,
      execute: Effect.sync(() => {
        const data = { source, compiler, catalog, engine: runtime, ...compile(source, available(descriptor)) }
        return { ...data, digest: hash(data) }
      })
    })
    const { digest, ...data } = artifact
    if (
      digest !== hash(data) || data.source !== source || data.compiler !== compiler ||
      data.catalog !== catalog || data.engine !== runtime
    ) {
      return yield* new HarnessError({
        code: "incompatible_journal",
        message: "The recorded workspace-v1 program or its host configuration changed."
      })
    }
    if (data.diagnostic) return Result.fail(new Cell.Rejected({ code: "compile_failed", message: data.diagnostic }))
    const cell = Cell.source("// workspace-v1 " + digest + "\n" + data.program)
    return Result.succeed({ source: cell, blocks: 1, program: data.program })
  })
