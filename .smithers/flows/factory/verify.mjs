import { test } from "node:test"
import { equal, ok } from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { stripTypeScriptTypes } from "node:module"

const rows = JSON.parse(readFileSync(new URL("./candidate.json", import.meta.url), "utf8"))
test("one producer per output", () => {
  ok(rows.length > 0)
  equal(new Set(rows.map((row) => row.output)).size, rows.length)
})
for (const { id, output, body, digest, contains } of rows) {
  test(id + " · verify emitted bytes", () => {
    ok(body.trim())
    equal(createHash("sha256").update(body).digest("hex"), digest)
    if (contains) ok(body.includes(contains), "Required text missing")
    if (/\.json$/i.test(output)) {
      JSON.parse(body)
    }
    if (/\.[cm]?[jt]s$/i.test(output)) {
      const source = /ts$/i.test(output) ? stripTypeScriptTypes(body) : body
      const syntax = spawnSync(
        process.execPath,
        ["--check", "--input-type=" + (/\.c[jt]s$/i.test(output) ? "commonjs" : "module")],
        { input: source, timeout: 10000 }
      )
      equal(syntax.status, 0, "Source syntax check failed")
    }
    ok(!/\.[jt]sx$/i.test(output), "JSX validation is unsupported")
  })
}
