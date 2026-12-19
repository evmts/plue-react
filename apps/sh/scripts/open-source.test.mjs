import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import data from "./open-source.json" with { type: "json" }
import { directory, tree } from "./open-source.mjs"

test("the reviewed selection links to maintained projects and published packages", () => {
  const roots = tree(data.rows)
  assert.deepEqual(roots.map(repo => repo.path), ["smithers", "claude-p", "vibelang", "smithers-fusions", "zmux", "gui"])
  assert.ok(roots.every(repo => repo.branch && !repo.archived && Number.isSafeInteger(repo.stars)))
  assert.deepEqual(data.rows.flatMap(row => row.npm ? [row.npm] : []).sort(), Object.keys(data.downloads).sort())
  for (const row of data.rows) {
    assert.ok(row.description)
    if (!row.path.includes("/")) continue
    assert.equal(row.stars, undefined)
    assert.equal(row.npm, row.name)
    if (!row.path.startsWith("smithers/")) continue
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "../../..", row.path.slice("smithers/".length), "package.json")))
    assert.equal(row.npm, manifest.name)
    assert.ok(!manifest.private)
    assert.equal(manifest.license, "MIT")
  }
  const html = directory()
  assert.equal(html.match(/data-source=/g).length, data.rows.length)
  assert.equal(html.match(/<summary /g).length, html.match(/class="nested"/g).length)
  assert.equal(html.match(/www.npmjs.com/g).length, Object.keys(data.downloads).length)
})

test("nesting resolves across missing intermediate folders and arbitrary input order", () => {
  const [root] = tree(["a/b/c/d", "a", "a/b"].map(path => ({ path })))
  assert.equal(root.children[0].children[0].path, "a/b/c/d")
  assert.throws(() => tree([{ path: "orphan/group" }]), /Missing repository/)
  assert.throws(() => tree([root, root]), /Duplicate/)
})

test("weekly totals include nested packages once, preserve zero and reject incomplete data", () => {
  assert.equal(Date.parse(data.end) - Date.parse(data.start), 6 * 86400000)
  assert.ok(Date.parse(data.asOf) >= Date.parse(data.end))
  const rows = [
    { path: "a", name: "A", description: "<script>x</script>", branch: "main", stars: 999 },
    { path: "a/b", name: "b", npm: "zero", description: "x" },
    { path: "a/b/c", name: "c", npm: "nested", description: "y" },
    { path: "a/d", name: "d", npm: "other", description: "z" },
    { path: "e", name: "E", branch: "main", description: "Native", stars: 1 },
  ]
  const downloads = { zero: 0, nested: 998, other: 5 }
  const html = directory({ ...data, downloads, rows })
  assert.match(html, /<strong>1,003<\/strong>/)
  assert.match(html, /3 packages/)
  assert.match(html, /0 downloads/)
  assert.match(html, /Outside npm/)
  assert.match(html, /&lt;script&gt;/)
  assert.doesNotMatch(html, /<script>|—/)
  assert.equal(html.match(/999/g).length, 1)
  assert.throws(() => directory({ ...data, rows, downloads: {} }), /Missing weekly downloads/)
  assert.throws(() => directory({ ...data, rows: [...rows, { path: "a/e", npm: "zero" }], downloads }), /Duplicate npm/)
})
