/**
 * Bundles the replay and session pages against a Smithers checkout or source archive.
 *   SMITHERS_SRC=/path/to/smithers node scripts/build.mjs [outdir]
 * The output is self-contained HTML in `dist/`, which is not checked in.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")

export async function buildPages(outdir = join(root, "dist")) {
  const smithers = process.env.SMITHERS_SRC
  const ui = join(resolve(smithers ?? ""), "packages/smithers/ui")
  if (smithers === undefined || !existsSync(join(ui, "src/agent-status/ToastStack.tsx"))) {
    throw new Error("Set SMITHERS_SRC to a Smithers source tree (README.md, Set up).")
  }
  mkdirSync(outdir, { recursive: true })
  for (const page of ["replay", "session"]) {
    const { outputFiles } = await build({
      entryPoints: [join(root, `src/${page}.tsx`)],
      bundle: true,
      write: false,
      format: "iife",
      target: "es2022",
      jsx: "automatic",
      charset: "utf8",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@smithers/agent-status": join(ui, "src/agent-status"),
        "@smthrs/ui-css": join(ui, "ui-css/src/index.ts"),
        "@smthrs/ui-styleguide": join(ui, "ui-styleguide/src/index.ts"),
      },
      nodePaths: [join(root, "node_modules")],
    })
    const script = outputFiles[0].text.replaceAll("</script", "<\\/script")
    writeFileSync(join(outdir, `${page}.html`), `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Agent activity ${page}</title><body><div id="root"></div><script>${script}</script></body></html>
`)
  }
  return outdir
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(await buildPages(process.argv[2]))
