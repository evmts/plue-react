// Run in its own Node process so the controlled filesystem read cannot reach other Vitest workers.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import provider from "@vitest/coverage-v8"

const root = mkdtempSync(join(tmpdir(), "coverage-child-"))
const raw = join(root, "subprocess")
const reports = join(root, "reports")
const path = join(raw, "coverage-1.json")
const other = join(raw, "coverage-2.json")
const read = fs.readFile
const take = () => provider.takeCoverage({ coverageFilesDirectory: reports })
try {
  mkdirSync(raw)
  mkdirSync(reports)
  const script = join(root, "ran.js")
  writeFileSync(script, "x()")
  const record = (count) => JSON.stringify({
    result: [{
      scriptId: "1",
      url: pathToFileURL(script).href,
      functions: [{ functionName: "", isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 3, count }] }]
    }]
  })
  provider.session = { post: async () => ({ result: [] }) }
  provider.extendedContextCoverageDir = raw
  writeFileSync(path, '{"result":[')
  writeFileSync(other, record(2))
  let reads = 0
  fs.readFile = async (name, ...args) => {
    const value = await read(name, ...args)
    // Finish writing after the reader has already seen the prefix. No timer race.
    if (resolve(name) === path && ++reads === 1) writeFileSync(path, record(1))
    return value
  }
  syncBuiltinESMExports()
  const report = await take()
  const { result } = JSON.parse(readFileSync(report, "utf8"))
  assert.deepEqual(result.map((entry) => entry.functions[0].ranges[0].count).sort(), [1, 2])
  assert.equal(reads, 2)
  assert.deepEqual(readdirSync(raw), [])

  // Never turn a truncated report into a green run, or destroy its complete sibling.
  writeFileSync(path, "")
  writeFileSync(other, record(3))
  await assert.rejects(take, SyntaxError)
  assert.equal(readFileSync(path, "utf8"), "")
  assert.equal(readFileSync(other, "utf8"), record(3))
  assert.equal(readdirSync(reports).length, 1)
} finally {
  fs.readFile = read
  syncBuiltinESMExports()
  rmSync(root, { recursive: true, force: true })
}
