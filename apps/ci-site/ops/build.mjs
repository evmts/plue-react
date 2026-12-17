// Share the existing workspace compiler and platform bindings with the Cloud app.
import { build } from "esbuild"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import vibelang from "vibelang-unplugin/esbuild"

export async function bundle(entry = "worker.ts") {
  const result = await build({
    absWorkingDir: import.meta.dirname,
    plugins: [vibelang()],
    entryPoints: [entry],
    bundle: true,
    write: false,
    minify: true,
    nodePaths: [resolve(import.meta.dirname, "../../mvp/node_modules")],
    format: "esm",
    platform: "browser",
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    external: ["node:*", "cloudflare:*"]
  })
  return result.outputFiles[0].text
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.stdout.write(await bundle())
