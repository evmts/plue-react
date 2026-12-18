import { test } from "node:test"
import assert from "node:assert/strict"
import { build } from "./site/build.mjs"

test("hosted CI offers an invitation instead of a personal wallet purchase", async () => {
  const pages = await build()
  for (const name of ["index.html", "docs/cloud.html", "pricing.html"]) {
    const page = pages.get(name)
    assert.match(page, /invite-only private alpha/i)
    assert.match(page, /href="\/invite"/)
    assert.doesNotMatch(page, /\$200?\s*(?:<small>)?\s*\/\s*mo|https:\/\/smithers\.sh\/cloud["`]/)
    assert.match(page, /without a charge/)
  }
})

test("the CI and pricing routes lead to a workspace, local checks and the sponsored trial", async () => {
  const pages = await build()
  const viewer = pages.get("ci.html")
  const pricing = pages.get("pricing.html")
  assert.match(viewer, /href="https:\/\/smithers\.sh\/ci"/)
  assert.match(viewer, /href="\/docs\/getting-started\/quickstart"/)
  assert.match(viewer, /href="\/pricing"/)
  assert.match(pricing, /Local and self-hosted Smithers CI are free/)
  assert.match(pricing, /no card/)
  assert.match(pricing, /requires a separate purchase/)
})
