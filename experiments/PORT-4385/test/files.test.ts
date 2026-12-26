import assert from "node:assert/strict"
import { renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { checkout } from "../src/files.ts"
import { repository } from "./support.ts"

describe("a checkout", () => {
  it("reads a file once until it changes", () => {
    const { root, write } = repository({ "a.ts": "one" })
    const files = checkout(root)
    assert.equal(files.read("a.ts"), "one")
    assert.equal(files.read("a.ts"), "one")
    assert.equal(files.spent().reads, 1)
    write("a.ts", "three")
    assert.equal(files.read("a.ts"), "three")
    assert.equal(files.spent().reads, 1)
  })
  it("never reads outside its root, and refuses what is too large", () => {
    const { root } = repository({ "in/a.ts": "in", "out.ts": "out", "in/big.ts": "x".repeat(100) })
    const files = checkout(join(root, "in"), { maxBytes: 50 })
    assert.equal(files.read("../out.ts"), undefined)
    assert.equal(files.read("missing.ts"), undefined)
    assert.throws(() => files.read("big.ts"), /larger than 50/)
  })
  it("finds a file under a new directory, nearest first", () => {
    const { root } = repository({ "apps/web/src/limits.ts": "", "packages/core/src/limits.ts": "", "other.ts": "" })
    assert.deepEqual(checkout(root).successors("packages/old/src/limits.ts"), [
      "packages/core/src/limits.ts",
      "apps/web/src/limits.ts"
    ])
  })
  it("keeps its index between processes and re-reads only what changed", () => {
    const { root, write } = repository({
      "a.ts": "export const firstLimit = 1\n",
      "b.ts": "export const secondLimit = 2\n",
      "c.ts": "export const thirdLimit = 3\n"
    })
    const index = join(root, "names.sqlite")
    const first = checkout(root, { index, relistMs: 0 })
    assert.equal(first.refresh(), 3)
    first.close()
    const second = checkout(root, { index, relistMs: 0 })
    assert.equal(second.refresh(), 0)
    assert.deepEqual(second.naming!("secondLimit"), ["b.ts"])
    write("a.ts", "export const movedLimit = 10\n")
    renameSync(join(root, "b.ts"), join(root, "d.ts"))
    unlinkSync(join(root, "c.ts"))
    assert.equal(second.refresh(), 2)
    assert.deepEqual(
      ["firstLimit", "secondLimit", "thirdLimit", "movedLimit"].map((word) => second.naming!(word)),
      [[], ["d.ts"], [], ["a.ts"]]
    )
    second.close()
  })
  it("does not index names too short to tell apart", () => {
    const { root } = repository({ "a.ts": "export const id = 1\n" })
    writeFileSync(join(root, "b.ts"), "id = 2\n")
    assert.deepEqual(checkout(root).naming!("id"), [])
  })
})
