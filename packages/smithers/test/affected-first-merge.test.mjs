import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workspace } from "../bin/affected/workspace.mjs"

test("first T3 merge preview ignores only a reproduced setup edit and keeps other manifest edits", async t => {
  const cwd = process.cwd()
  const root = mkdtempSync(join(tmpdir(), "smithers-first-merge-"))
  t.after(() => { process.chdir(cwd); rmSync(root, { recursive: true, force: true }) })
  process.chdir(root)
  const git = (...args) => execFileSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=Test",
    "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" })
  mkdirSync("apps/web/src", { recursive: true })
  writeFileSync(".gitignore", "node_modules/\n")
  const before = '{"name":"@t3tools/monorepo","scripts":{"test":"vp test"}}'
  writeFileSync("package.json", before)
  writeFileSync("apps/web/package.json", '{"name":"@t3tools/web"}')
  const a = "apps/web/src/a.test.ts"
  const b = "apps/web/src/b.test.ts"
  writeFileSync(a, "export const a = 1")
  writeFileSync(b, "export const b = 1")
  git("init", "-q")
  git("add", ".")
  git("commit", "-qm", "parent")
  writeFileSync(a, "export const a = 2")
  git("commit", "-qam", "change one test")
  const after = JSON.stringify({ ...JSON.parse(before), smithers: { example: "t3code" } })
  const example = {
    id: "t3code", root: "apps/web", tests: "apps/web/src",
    setupOnly: original => original === before && readFileSync("package.json", "utf8") === after
  }
  const reports = []
  t.mock.method(console, "log", line => reports.push(JSON.parse(line)))
  writeFileSync("package.json", after)
  await workspace(example, { base: "HEAD~1", "dry-run": true })
  assert.deepEqual(reports[0].changed, [a])
  assert.deepEqual(reports[0].selected, [a])
  writeFileSync("package.json", after.replace("vp test", "vp test --changed"))
  await workspace(example, { base: "HEAD~1", "dry-run": true })
  assert.ok(reports[1].changed.includes("package.json"))
  assert.deepEqual(reports[1].selected, [a, b])
})
