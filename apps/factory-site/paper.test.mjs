import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { build } from "./build.mjs"

test("Factory ships Paper, Newsreader and all four Apron comparisons offline", async () => {
  const html = await build()
  const paper = readFileSync(new URL("../../packages/smithers/ui/design/paper.css", import.meta.url), "utf8")
  assert.match(html, /<html [^>]*class="sm-paper"/)
  assert.equal(html.split(paper).length, 2)
  assert.match(html, /@font-face\{font-family:Newsreader/)
  assert.doesNotMatch(html, /<link[^>]*rel="stylesheet"|@import|<script[^>]+src=/)
  const primary = html.match(/<button [^>]*sui-button-solid[^>]*>.*?<\/button>/s)?.[0]
  assert.match(primary, /data-copy-target="prompt" hidden>/)
  assert.match(primary, /Copy skill prompt/)
  assert.equal(html.match(/<b [^>]*sui-badge-success[^>]*>\d cached/g)?.length, 4)
  assert.match(html, /\.step \{[^}]*background: var\(--sm-surface\)/)
  assert.match(html, /<svg [^>]*class="plates"/)
  for (const id of ["mentions", "language", "fix", "replay"]) {
    assert.ok(html.includes('id="run-' + id + '"'))
    assert.ok(html.includes('input[value="' + id + '"]:checked'))
  }
})
