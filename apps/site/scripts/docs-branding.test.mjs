import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, existsSync } from "node:fs"
import { paperTokens } from "../../../packages/smithers/ui/src/design/tokens.ts"
import { paper } from "../../../packages/smithers/ui/ui-styleguide/src/themes/paper.ts"

test("hosted docs do not advertise a CLI release as the product version", () => {
  const config = readFileSync(new URL("../astro.config.mjs", import.meta.url), "utf8")
  assert.doesNotMatch(config, /routeMiddleware:.*docs-notice/)
  assert.equal(existsSync(new URL("./docs-notice.mjs", import.meta.url)), false)
})
test("Starlight uses the shared Paper tokens in each theme", () => {
  const css = readFileSync(new URL("../src/styles/starlight.css", import.meta.url), "utf8")
  const generated = css.split("/* End Paper tokens */")[0]
  const blocks = [...generated.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  assert.equal(blocks.length, 2)
  for (const [index, mode, selector] of [
    [0, "dark", ":root, ::backdrop"],
    [1, "light", ':root[data-theme="light"], [data-theme="light"] ::backdrop'],
  ]) {
    const [, selectors, body] = blocks[index]
    assert.equal(selectors.replace(/\/\*.*?\*\//gs, "").trim().replace(/\s+/g, " "), selector)
    const tokens = paperTokens[mode]
    const expected = mode === "dark" ? { ...paperTokens.common, ...tokens } : tokens
    assert.deepEqual(body.trim().split(/;\s*/).filter(Boolean),
      Object.entries(expected).map(([role, value]) => `--sm-${role}: ${value}`), mode)

    assert.equal(tokens.paper, paper[mode].bg)
    assert.equal(tokens.ink, paper[mode].text)
    assert.equal(tokens.brand, paper[mode].brand)
  }
  assert.equal(paperTokens.light.muted, paper.light.textMuted)
  assert.equal(paperTokens.light.surface, paper.light.surface)
})

test("Node provider example labels its private model host before importing it", () => {
  const docs = readFileSync(new URL("../../../packages/smithers/flows/platform-node/docs/api.md", import.meta.url), "utf8")
  assert.match(docs, /`@smthrs\/model-host` package is workspace-private/)
})
