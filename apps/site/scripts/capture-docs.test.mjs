import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { check, localOrigin, orphans, select, THEMES, write } from "./capture-docs.mjs"
import { shots } from "./docs-shots.mjs"

const here = "Chromium 1 on test"
const all = [{ id: "one" }, { id: "two" }]
const taken = (id, look = "same") =>
  THEMES.map((theme) => ({ id, theme, png: Buffer.from(`${id} ${theme} ${look}`), webp: Buffer.from(`webp ${id} ${theme} ${look}`) }))
const directory = (t) => {
  const path = mkdtempSync(join(tmpdir(), "docs-shots-"))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test("screenshots only come from the app on this machine", () => {
  assert.equal(localOrigin("https://localhost:1443/app"), "https://localhost:1443")
  assert.equal(localOrigin("http://127.0.0.1:1337"), "http://127.0.0.1:1337")
  assert.equal(localOrigin("http://[::1]:1337"), "http://[::1]:1337")
  for (const origin of ["https://smithers.sh", "https://localhost.example.com", "file:///app"]) {
    assert.throws(() => localOrigin(origin), /not on this machine/)
  }
})

test("--only names shots that exist", () => {
  assert.equal(select(all, undefined), all)
  assert.deepEqual(select(all, "two"), [{ id: "two" }])
  assert.throws(() => select(all, "one,three"), /no such shot: three/)
})

test("a repeated capture reports nothing, and each kind of drift is named", (t) => {
  const path = directory(t)
  const captures = all.flatMap(({ id }) => taken(id))
  assert.equal(check(path, here, taken("one"), all).at(-1), "one.dark.webp: missing")
  write(path, here, captures, all)
  assert.deepEqual(check(path, here, captures, all), [])

  assert.deepEqual(check(path, here, taken("one", "new look"), all), ["one.light.webp: changed", "one.dark.webp: changed"])
  assert.deepEqual(check(path, "Chromium 2 on test", taken("one", "new look"), all), [
    "taken with Chromium 1 on test, not Chromium 2 on test: capture again"
  ])

  writeFileSync(join(path, "one.light.webp"), "edited by hand")
  rmSync(join(path, "two.dark.webp"))
  writeFileSync(join(path, "retired.light.webp"), "old")
  assert.deepEqual(orphans(path, all), ["retired.light.webp"])
  assert.deepEqual(check(path, here, captures, all), [
    "retired.light.webp: no shot produces it",
    "one.light.webp: not the captured file",
    "two.dark.webp: missing"
  ])
})

test("capturing one shot keeps the others, and never mixes browsers", (t) => {
  const path = directory(t)
  write(path, here, all.flatMap(({ id }) => taken(id)), all)
  write(path, here, taken("two", "new look"), all)
  assert.deepEqual(check(path, here, [...taken("one"), ...taken("two", "new look")], all), [])
  const before = readdirSync(path).map((name) => readFileSync(join(path, name), "utf8"))
  assert.throws(() => write(path, "Chromium 2 on test", taken("two"), all), /capture every shot/)
  assert.deepEqual(readdirSync(path).map((name) => readFileSync(join(path, name), "utf8")), before)
})

test("a screenshot a page shows has a shot, with the page's alt text", () => {
  const pages = new URL("../docs/app/pages/", import.meta.url)
  const alt = new Map(shots.map((shot) => [shot.id, shot.alt]))
  assert.equal(alt.size, shots.length, "shot ids are unique")
  for (const name of readdirSync(pages)) {
    for (const [, text, id] of readFileSync(new URL(name, pages), "utf8").matchAll(/!\[([^\]]*)\]\(images\/([^)]+)\.webp\)/g)) {
      assert.equal(alt.get(id), text, `${name}: images/${id}.webp`)
    }
  }
})
