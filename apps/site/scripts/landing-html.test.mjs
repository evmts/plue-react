import { installedPin } from "./public-install.mjs"
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { landingCopy } from "../src/data/landingCopy.ts"

const html = (path) => readFileSync(new URL(`../dist/${path}/index.html`, import.meta.url), "utf8")

test("the built landing shows the launch thesis and two quickstarts", () => {
  const page = html(".")
  const radios = [...page.matchAll(/<input type="radio" name="example" value="([^"]+)"( checked)?/g)]
  assert.deepEqual(radios.map(([, label, checked]) => [label, Boolean(checked)]), [
    ["SDK quickstart", true],
    ["smithers-ci", false]
  ])
  assert.match(page, /<h1>Smithers 1\.0<\/h1>/)
  const text = page.replace(/&(?:#39|#x27|apos);/gi, "'")
  assert.ok(text.includes(landingCopy.eyebrow))
  assert.ok(text.includes(landingCopy.tagline))
  assert.match(page, /<span>fix\.ts<\/span>/)
  assert.match(page, /Action\.make\(/)
  assert.match(page, /implementationVersion/)
  assert.match(page, new RegExp("npx --yes smithers-ci@" + installedPin().replaceAll(".", "\\.") + " --commits 10\\b"))
  assert.equal([...page.matchAll(/<button[^>]*data-copy-example/g)].length, 2)
  assert.doesNotMatch(page, /smthrs@next|codebase maintainer agent/)
  const buttons = [...page.matchAll(/<a class="landing-button[^"]*" href="([^"]+)"[^>]*>([^<]+)<\/a>/g)]
  assert.deepEqual(buttons.map(([, href, label]) => [label, href]), [
    [landingCopy.docs.label, landingCopy.docs.href],
    [landingCopy.source.label, landingCopy.source.href]
  ])
})

test("the built demo preserves the space before WORKSPACE.ts", () => {
  const page = html("demo").replace(/<[^>]+>/g, "")
  assert.match(page, /A root\s+WORKSPACE\.ts declares/)
})
