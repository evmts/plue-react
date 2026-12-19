import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { Effect } from "effect"
import { paperNames, paperTokens, paperVars } from "@smthrs/ui/design"
import { badge, button, card, field, segment } from "@smthrs/ui/effect"
import { renderPaper } from "@smthrs/ui/effect/server"

test("compiled stylesheet scopes all selectors and exposes every role", () => {
  const css = readFileSync(new URL(import.meta.resolve("@smthrs/ui/design.css")), "utf8")
  assert.match(css, /tailwindcss v4/)
  assert.doesNotMatch(css, /@apply|@import|:root|@property/)
  for (const selector of css.split("\n").map(line => line.trim()).filter(line => line.endsWith("{") && !/^@(media|supports) /.test(line))) {
    assert.match(selector, /^\.sm-paper\b/)
  }
  for (const key of paperNames) {
    assert.equal(paperVars[key], "var(--sm-" + key + ")")
    for (const palette of [paperTokens.light, paperTokens.dark]) {
      assert.ok(css.includes("--sm-" + key + ": " + (palette[key] ?? paperTokens.common[key]) + ";"))
    }
  }
})

test("server renders named controls, safe text, busy state and card slots", async () => {
  const html = await Effect.runPromise(renderPaper(h => card(h, {
    title: "<script>", description: "Inspect", action: badge(h, "OK", "success"),
    content: field(h, { name: "repo", label: "Repository", error: "Required", required: true }),
    footer: button(h, "Save", { busy: true, variant: "solid" })
  })))
  assert.ok(html.includes("&lt;script&gt;"))
  for (const slot of ["card", "card-header", "card-title", "card-description", "card-action", "badge",
    "card-content", "input", "card-footer", "button"]) assert.ok(html.includes('data-slot="' + slot + '"'))
  for (const attribute of ['for="repo"', 'aria-describedby="repo-error"', 'id="repo-error"', 'aria-invalid="true"',
    'type="button"', 'aria-busy="true"', 'disabled', 'sui-button-solid', 'sui-badge-success']) assert.ok(html.includes(attribute), attribute)
})

test("segment has one native radio group and one default", async () => {
  const html = await Effect.runPromise(renderPaper(h => segment(h, {
    name: "scope", label: "Checks", value: "all",
    options: [{ value: "affected", label: "Affected" }, { value: "all", label: "All" }]
  })))
  assert.match(html, /<legend>Checks<\/legend>/)
  assert.equal(html.match(/name="scope"/g).length, 2)
  assert.equal(html.match(/checked/g).length, 1)
  assert.match(html, /value="all"[^>]*checked/)
})
