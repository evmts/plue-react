import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import test from "node:test"
import data from "./open-source.json" with { type: "json" }
import { directory, tree } from "./open-source.mjs"

test("every library manifest belongs to its physical parent and links to its source", () => {
  const root = join(import.meta.dirname, "../../..")
  const inventory = new Map(data.rows.map(row => [row.path, row]))
  function scan(path) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (["node_modules", "test", "tests", "fixtures", "dist", "fuzz-targets", "target", ".turbo"].includes(entry.name)) continue
      if (entry.isDirectory()) scan(join(path, entry.name))
      if (entry.name === "package.json") {
        const manifest = JSON.parse(readFileSync(join(path, entry.name)))
        const key = "smithers/" + relative(root, path)
        const row = inventory.get(key)
        assert.equal(row?.name, manifest.name, key)
        if (manifest.private) assert.equal(row.npm, undefined)
      }
    }
  }
  scan(join(root, "packages"))
  const roots = tree(data.rows)
  assert.equal(roots.length, 49)
  assert.ok(roots.some(repo => repo.name === "zmux" && repo.children.length === 3))
  const html = directory()
  assert.equal(html.match(/data-source=/g).length, data.rows.length)
  assert.equal(html.match(/<summary /g).length, html.match(/class="nested"/g).length)
  assert.ok(data.rows.every(row => row.description && (row.path.includes("/") ? row.stars === undefined : row.stars >= 0)))
})

test("nesting resolves across missing intermediate folders and arbitrary input order", () => {
  const [root] = tree(["a/b/c/d", "a", "a/b"].map(path => ({ path })))
  assert.equal(root.children[0].children[0].path, "a/b/c/d")
  assert.throws(() => tree([{ path: "orphan/group" }]), /Missing repository/)
  assert.throws(() => tree([root, root]), /Duplicate/)
})

test("weekly figures distinguish zero from unavailable, escape public metadata and never repeat stars", () => {
  assert.equal(Date.parse(data.end) - Date.parse(data.start), 6 * 86400000)
  assert.ok(Date.parse(data.asOf) >= Date.parse(data.end))
  assert.ok(Object.values(data.downloads).every(value => Number.isSafeInteger(value) && value >= 0))
  const html = directory({ ...data, downloads: { zero: 0 }, rows: [
    { path: "a", name: "A", description: "<script>x</script>", branch: "main", stars: 999 },
    { path: "a/b", name: "b", npm: "zero", description: "x" },
    { path: "a/c", name: "c", npm: "missing", description: "y" },
  ] })
  assert.match(html, /0 downloads/)
  assert.match(html, /&lt;script&gt;/)
  assert.doesNotMatch(html, /<script>|package\/missing/)
  assert.equal(html.match(/999/g).length, 1)
  assert.equal(html.match(/<td>—<\/td>/g).length, 4)
})
