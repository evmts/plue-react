import { test } from "node:test"
import assert from "node:assert/strict"
import { build } from "./site/build.mjs"

test("hosted CI offers an invitation instead of a personal wallet purchase", async () => {
  const pages = await build()
  for (const name of ["index.html", "docs/cloud.html"]) {
    const page = pages.get(name)
    assert.match(page, /invite-only private alpha/i)
    assert.match(page, /href="\/invite"/)
    assert.doesNotMatch(page, /\$200?\s*(?:<small>)?\s*\/\s*mo|https:\/\/smithers\.sh\/cloud["`]/)
    assert.match(page, /without a charge/)
  }
})
