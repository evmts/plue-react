import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { compile } from "tailwindcss"
import { paperTokens } from "../src/design/tokens.ts"

const here = import.meta.dirname
const declarations = roles => Object.entries(roles).map(([key, value]) => `--sm-${key}: ${value};`).join("\n")
const { common, light, dark } = paperTokens
const source = `
.sm-paper { color-scheme: light; ${declarations(common)} ${declarations(light)} }
.sm-paper[data-theme=dark] { color-scheme: dark; ${declarations(dark)} }
@media (prefers-color-scheme: dark) {
  .sm-paper:not([data-theme=light]) { color-scheme: dark; ${declarations(dark)} }
}
${readFileSync(join(here, "source.css"), "utf8")}`
const css = (await compile(source)).build([])
const exporting = process.argv[2] === "--export"
const directory = exporting ? resolve(process.argv[3]) : here
const file = join(directory, "paper.css")
if (process.argv[2] === "--check") {
  if (readFileSync(file, "utf8") !== css) throw new Error("Regenerate paper.css with pnpm design:build")
} else {
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, css)
  if (exporting) writeFileSync(join(directory, "paper.json"), JSON.stringify(paperTokens, null, 2) + "\n")
}
