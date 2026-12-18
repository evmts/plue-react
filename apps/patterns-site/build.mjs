// Keep the editor dependency-free on first paint. Play and generation load
// the browser build of the workspace Smithers engine on demand.
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import vibelang from "vibelang-unplugin/esbuild"
import { readCatalog } from "./catalog.mjs"

/** @param {string} html */
export const catalogModule = (html) => {
  const raw = readCatalog(html)
  const sections = raw.sections.map(({ key, index, title, note, items }) => ({
    key,
    index,
    title,
    note,
    items: items.map(({ name, description, sources }) => ({ name, description, sources }))
  }))
  return "// Generated from site/index.html by build.mjs. Do not edit by hand.\nexport const catalog = " +
    JSON.stringify({ sections }) + "\n"
}

export const syncCatalog = () => {
  const html = readFileSync(new URL("./site/index.html", import.meta.url), "utf8")
  writeFileSync(new URL("./catalog-data.mjs", import.meta.url), catalogModule(html))
}

export const bundle = () => {
  syncCatalog()
  return build({
    absWorkingDir: fileURLToPath(new URL(".", import.meta.url)),
    plugins: [vibelang({ root: fileURLToPath(new URL("../../packages/smithers/flows/engine/", import.meta.url)) })],
    entryPoints: ["runtime.mjs"], outfile: "site/smithers-runtime.mjs",
    bundle: true, minify: true, platform: "browser", format: "esm"
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await bundle()
