import assert from "node:assert/strict"
import { build, indexes } from "./site/build.mjs"
import { previewRelease } from "./site/preview.ts"

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test")

test("Cloud is waitlist-only across pages, copyable prompts and search summaries", async () => {
  const pages = await build()
  const index = indexes(pages)
  for (const [name, html] of [...pages, ...Object.entries(index)]) {
    // Ignore bundled JavaScript identifiers such as $1 in the component playground.
    const copy = html.replace(/<(style|script)\b[^>]*>[^]*?<\/\1>/g, "")
    assert.doesNotMatch(copy, /\$\s*\d|sponsored trial|paid plan|compute credits?|top-up|cloud-cap\.png|https:\/\/smithers\.sh\/cloud["\x60]/i, name)
  }
  for (const name of ["index.html", "docs/cloud.html", "pricing.html", "blog/launch.html"]) {
    const page = pages.get(name)
    assert.match(page, /invite-only private alpha/i, name)
    assert.match(page, /private waitlist/i, name)
    assert.match(page, /href="\/invite"/, name)
  }
  const prompt = index["prompt.md"]
  assert.match(prompt, /Savings vary.*no change.*slowdowns/i)
  assert.match(prompt, /matching failures.*passing checks/i)
  assert.match(prompt, /reserves the greater of 5 GB or 2% of the disk/)
  assert.doesNotMatch(prompt, /fails to make CI significantly faster|compatible with any CI/i)
  assert.match(prompt, /private waitlist.*does not grant access/i)
  assert.match(prompt, /https:\/\/ci\.smithers\.sh\/invite/)
  assert.match(pages.get("invite.html"), /private waitlist.*Access isn’t automatic/)
  for (const name of ["invite.html", "contact.html"]) {
    const page = pages.get(name)
    assert.match(page, /href="https:\/\/smithers\.sh\/privacy\/"/)
    assert.match(page, /href="mailto:support@smithers\.sh">Request deletion or help/)
  }
})

test("every served command and agent prompt uses the pinned public preview", async () => {
  const { version } = previewRelease()
  const pages = await build()
  const index = indexes(pages)
  for (const [name, text] of [...pages, ...Object.entries(index)]) {
    assert.doesNotMatch(text, /smithers-ci@(?:next|latest)\b/, name)
    for (const [, found] of text.matchAll(/smithers-ci@(\d[\w.-]*)/g)) assert.equal(found, version, name)
  }
  const confirm = "npm view smithers-ci@" + version + " version"
  const count = text => text.split(confirm).length - 1
  assert.equal(count(index["prompt.md"]), 1)
  assert.equal(count(pages.get("index.html")), 2)
  for (const name of ["docs.html", "docs/getting-started/quickstart.html"]) {
    assert.equal(count(pages.get(name).match(/<p id="prompt-benchmark">(.+?)<\/p>/)[1]), 1, name)
  }
})

test("the CI and pricing routes lead to the viewer, local checks and the waitlist", async () => {
  const pages = await build()
  const viewer = pages.get("ci.html")
  const pricing = pages.get("pricing.html")
  assert.match(viewer, /href="https:\/\/smithers\.sh\/ci"/)
  assert.match(viewer, /href="\/docs\/getting-started\/quickstart"/)
  assert.match(viewer, /href="\/pricing"/)
  assert.match(pricing, /Local and self-hosted Smithers CI are free/)
  assert.match(pricing, /href="\/docs\/getting-started\/quickstart"/)
  assert.match(pricing, /Joining the waitlist does not grant access/)
})
