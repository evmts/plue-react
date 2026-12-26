/** The unmodified Smithers `apply_patch` handler, run on a real directory. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as path from "node:path"

const root = process.env.SMITHERS_SRC
if (!root) throw new Error("Set SMITHERS_SRC to an unpacked smithers checkout, then run link.mjs")
const std = path.join(path.resolve(root), "packages/smithers/agent/std/src")
const ApplyPatch = await import(path.join(std, "ApplyPatch.ts"))
/** The parser and matcher `run` itself uses. */
export const Engine = await import(path.join(std, "internal/ApplyPatch.ts"))
/** The nearest-region finder the sibling `edit` flow uses in its errors. */
export const Match = await import(path.join(std, "internal/Match.ts"))

export type Files = Readonly<Record<string, string>>
export type Outcome =
  | { readonly ok: true; readonly files: Files; readonly output: string }
  | { readonly ok: false; readonly files: Files; readonly code: string; readonly message: string }

const work = path.resolve(process.env.PILOT_WORK ?? path.join(import.meta.dirname, ".work"))
const memo = new Map<string, Outcome>()

const snapshot = (dir: string, prefix = ""): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const entry of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    const name = path.posix.join(prefix, entry.name)
    if (entry.isDirectory()) Object.assign(out, snapshot(dir, name))
    else out[name] = fs.readFileSync(path.join(dir, name), "utf8")
  }
  return out
}

/** Applies `patch` to `files`. Deterministic, so a repeated call is answered from memory. */
export const apply = async (files: Files, patch: string): Promise<Outcome> => {
  const key = JSON.stringify([files, patch])
  const known = memo.get(key)
  if (known) return known
  fs.mkdirSync(work, { recursive: true })
  const dir = fs.mkdtempSync(path.join(work, "run-"))
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  const before = process.cwd()
  process.chdir(dir)
  try {
    const settled: any = await Effect.runPromise(
      ApplyPatch.run({ input: patch }).pipe(Effect.result, Effect.provide(NodeServices.layer)) as any
    )
    const after = snapshot(dir)
    const outcome: Outcome = settled._tag === "Success"
      ? { ok: true, files: after, output: settled.success.output }
      : { ok: false, files: after, code: settled.failure.code, message: settled.failure.message }
    memo.set(key, outcome)
    return outcome
  } finally {
    process.chdir(before)
  }
}
