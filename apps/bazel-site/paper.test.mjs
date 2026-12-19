import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { syncPaper } from "./sync-paper.mjs"

const read = path => readFileSync(new URL(path, import.meta.url), "utf8")

test("the static Worker embeds the current Paper stylesheet and Smithers wordmark", () => {
  syncPaper(true)
  const html = read("./site/index.html")
  assert.match(html, /<html [^>]*class="sm-paper"/)
  assert.match(html, /<button [^>]*sui-button sui-button-sm[^>]*id="copy-cli"/)
  assert.match(html, /\.table-wrap \{[^}]*background: var\(--sm-surface\)/)
  assert.doesNotMatch(html, /<link[^>]*rel="stylesheet"|@import|<script[^>]+src=/)
})

test("Starlight keeps control of the theme and uses Paper for its reading surfaces", () => {
  const css = read("../site/src/styles/starlight.css")
  assert.doesNotMatch(css, /prefers-color-scheme/)
  assert.match(css, /--sl-color-black: var\(--sm-paper\)/)
  assert.match(css, /--sl-color-gray-2: var\(--sm-ink\)/)
  assert.match(css, /--sl-color-accent: var\(--sm-brand\)/)
  assert.match(css, /:root\[data-theme="light"\][^{]*\{[^}]*--sl-color-bg-sidebar: var\(--sm-paper\)/)
})
