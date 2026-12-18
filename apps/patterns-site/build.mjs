// Keep the editor dependency-free on first paint. Play and generation load
// the browser build of the workspace Smithers engine on demand.
import { build } from "esbuild"
import vibelang from "vibelang-unplugin/esbuild"
import { fileURLToPath } from "node:url"

export const bundle = () => build({
  absWorkingDir: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [vibelang({ root: fileURLToPath(new URL("../../packages/smithers/flows/engine/", import.meta.url)) })],
  entryPoints: ["runtime.mjs"], outfile: "site/smithers-runtime.mjs",
  bundle: true, minify: true, platform: "browser", format: "esm"
})

if (process.argv[1] === fileURLToPath(import.meta.url)) await bundle()
