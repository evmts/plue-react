import assert from "node:assert/strict"
import { paperTokens } from "@smthrs/ui/design"
import { siteStyles } from "./site/shell.mjs"
import { responseStyles } from "./site/theme.ts"

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test")

for (const surface of ["home", "guide", "forms", "charts", "response"]) {
  test(`${surface} uses Paper in both schemes without overriding the CI palette`, () => {
    const css = surface === "response" ? responseStyles : siteStyles(surface)
    const values = name => [...css.matchAll(new RegExp(`--${name}:\\s*([^;}]+)`, "g"))].map(match => match[1].trim())
    const { light, dark, common } = paperTokens
    for (const role of ["paper", "ink", "muted", "rule", "line", "focus", "warning", "run", "ran"]) {
      assert.deepEqual(values(role), [light[role], dark[role]], role)
    }
    assert.deepEqual(values("green"), [light.success, dark.success])
    assert.deepEqual(values("bad"), [light.danger, dark.danger])
    for (const [name, value] of Object.entries({
      sans: common.sans, mono: common.mono, target: common.target,
      "space-1": common.space, "r-1": common.control, "r-3": common.card
    })) assert.deepEqual(values(name), [value], name)
    assert.match(css, /@media \(prefers-color-scheme: dark\)/)
    assert.match(css, /font: [^;]+var\(--sans\)/)
    if (surface === "response") assert.doesNotMatch(css, /url\(|@import/)
    else assert.match(css, /@font-face/)
  })
}
