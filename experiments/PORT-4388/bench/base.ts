/**
 * Reaches the unmodified originals in a checkout named by `SMITHERS_BASE`:
 * its plugin package, its first-party Fleet plugin and its realm renderer.
 * Everything is bundled in memory; nothing is written to the checkout.
 */
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"

const named = process.env["SMITHERS_BASE"]
if (named === undefined) throw new Error("Set SMITHERS_BASE to a Smithers checkout with its dependencies installed")

/** The checkout. */
export const base = named.replace(/\/$/, "")

/** The plugin package's own source. */
export const pluginPackage = `${base}/packages/smithers/agent/plugin`

const ui = `${base}/packages/smithers/ui`
const resolve = createRequire(`${ui}/package.json`)
const esbuild = resolve("esbuild") as {
  build: (options: object) => Promise<{ outputFiles: ReadonlyArray<{ path: string; text: string }> }>
}

/** Bundles `contents`, which may import the originals by path and this experiment by `experiment/…`. */
export const bundle = async (
  contents: string,
  options: { readonly platform?: "browser" | "node"; readonly format?: "esm" | "iife" } = {}
): Promise<{ readonly script: string; readonly styles: string }> => {
  const vibelang = (await import(pathToFileURL(`${ui}/node_modules/vibelang-unplugin/src/esbuild.js`).href)).default
  const here = new URL("..", import.meta.url).pathname
  const { outputFiles } = await esbuild.build({
    stdin: { contents, resolveDir: here, loader: "tsx" },
    bundle: true,
    write: false,
    outdir: here,
    format: options.format ?? "esm",
    platform: options.platform ?? "browser",
    target: "es2023",
    minify: true,
    legalComments: "none",
    jsx: "automatic",
    logLevel: "error",
    define: { "process.env.NODE_ENV": '"production"' },
    alias: {
      original: base,
      "@smthrs/ui": `${ui}/src/index.ts`,
      "@smthrs/plugin": `${pluginPackage}/src/index.ts`
    },
    nodePaths: [`${ui}/node_modules`, `${pluginPackage}/node_modules`, `${base}/node_modules`],
    plugins: [vibelang({ root: ui })]
  })
  const text = (suffix: string): string => outputFiles.find(({ path }) => path.endsWith(suffix))?.text ?? ""
  return { script: text(".js"), styles: text(".css") }
}

/** Runs `contents` in Node and answers its exports. */
export const load = async <A>(contents: string): Promise<A> => {
  const { script } = await bundle(contents, { platform: "node" })
  return (await import(`data:text/javascript;base64,${Buffer.from(script).toString("base64")}`)) as A
}

/** The checkout's Playwright, over the browser named by `CHROME`, or its own. */
export const browser = async () => {
  const { chromium } = resolve("playwright") as typeof import("playwright")
  const executablePath = process.env["CHROME"]
  return chromium.launch(executablePath === undefined ? {} : { executablePath })
}
