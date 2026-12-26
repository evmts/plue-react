/**
 * A Bun preload that edits source files as they load, in memory, so a changed
 * loop can be tried without touching a checkout. `LOOP_EDITS` names a JSON
 * file: `[{ file, find, replace }]`, or `{ file, contents }` for a whole file.
 * Each `find` must occur exactly once, so an edit that no longer applies stops
 * the run instead of testing nothing.
 */
import { readFileSync } from "node:fs"

export type Edit = { readonly file: string; readonly find: string; readonly replace: string } | { readonly file: string; readonly contents: string }

const path = process.env["LOOP_EDITS"]
const byFile = new Map<string, Array<Edit>>()
for (const edit of path === undefined ? [] : JSON.parse(readFileSync(path, "utf8")) as ReadonlyArray<Edit>) byFile.set(edit.file, [...(byFile.get(edit.file) ?? []), edit])

export const apply = (contents: string, edit: Edit): string => {
  if ("contents" in edit) return edit.contents
  const at = contents.indexOf(edit.find)
  if (at < 0 || contents.indexOf(edit.find, at + 1) >= 0) throw new Error(`the edit does not apply exactly once to ${edit.file}: ${edit.find.slice(0, 80)}`)
  return contents.slice(0, at) + edit.replace + contents.slice(at + edit.find.length)
}

if (byFile.size > 0 && typeof Bun !== "undefined") {
  const escaped = [...byFile.keys()].map((file) => file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  Bun.plugin({
    name: "loop-edits",
    setup: (build: any) => {
      build.onLoad({ filter: new RegExp(`^(?:${escaped.join("|")})$`) }, (module: { readonly path: string }) => ({
        contents: byFile.get(module.path)!.reduce(apply, readFileSync(module.path, "utf8")),
        loader: module.path.endsWith(".js") ? "js" : "ts"
      }))
    }
  })
}
