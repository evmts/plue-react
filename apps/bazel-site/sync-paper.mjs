// Run node apps/bazel-site/sync-paper.mjs after rebuilding @smthrs/ui/design.
// Bazel's Worker allows only inline styles. Starlight owns its root and theme.
import { readFileSync, writeFileSync } from "node:fs"
import { paperTokens } from "../../packages/smithers/ui/src/design/tokens.ts"

const read = path => readFileSync(new URL(path, import.meta.url), "utf8")
const paper = read("../../packages/smithers/ui/design/paper.css")
const mark = read("../../packages/ci/scripts/site/mark.svg").trim()
const declarations = tokens => Object.entries(tokens)
  .map(([key, value]) => `\t--sm-${key}: ${value};`).join("\n")

const docs = `:root,
::backdrop {
${declarations(paperTokens.common)}
${declarations(paperTokens.dark)}
}

:root[data-theme="light"],
[data-theme="light"] ::backdrop {
${declarations(paperTokens.light)}
}`

function replace(source, start, end, content) {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from + start.length)
  if (from < 0 || to < 0) throw new Error("Missing sync markers for " + start)
  return source.slice(0, from + start.length) + "\n" + content + "\n" + source.slice(to)
}

export function syncPaper(check = false) {
  const page = "site/index.html"
  const styles = "../site/src/styles/starlight.css"
  const html = replace(read(page), '<style id="smithers-paper">', "</style>", paper.trim())
  for (const [path, output] of [
    [page, replace(html, "<!-- wordmark -->", "<!-- /wordmark -->", mark)],
    [styles, replace(read(styles), "/* Paper tokens from apps/bazel-site/sync-paper.mjs */", "/* End Paper tokens */", docs)]
  ]) {
    if (output === read(path)) continue
    if (check) throw new Error(path + " is stale. Run node apps/bazel-site/sync-paper.mjs")
    writeFileSync(new URL(path, import.meta.url), output)
  }
}

if (import.meta.main) syncPaper(process.argv.includes("--check"))
