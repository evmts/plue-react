/** The repository's own toolchain, found from its root: esbuild with VibeLang, workerd, and the original gate. */
import { existsSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")

const { default: vibelang } = await import("vibelang-unplugin/esbuild")
export const esbuild = await import("esbuild")
export const original = await import(
  pathToFileURL(join(repoRoot, "packages/repo-targets/src/HiddenHostAccess.ts")).href
)
export const contract = await import(
  pathToFileURL(join(repoRoot, "packages/repo-targets/browser/browser-contract.mjs")).href
)

/** `WORKERD`, or the newest workerd the lockfile installed. */
export const workerdBinary = () => {
  if (process.env.WORKERD) return process.env.WORKERD
  const store = join(repoRoot, "node_modules/.pnpm")
  const prefix = `@cloudflare+workerd-${process.platform}-`
  const packages = (existsSync(store) ? readdirSync(store) : []).filter((name) => name.startsWith(prefix)).sort()
  for (const name of packages.reverse()) {
    const scope = join(store, name, "node_modules/@cloudflare")
    const file = join(scope, readdirSync(scope)[0], "bin/workerd")
    if (existsSync(file)) return file
  }
  throw new Error("workerd is not installed: run `pnpm install`, or set WORKERD")
}

const packageDirectory = (file) => {
  for (let directory = dirname(file);; directory = dirname(directory)) {
    if (existsSync(join(directory, "package.json")) || dirname(directory) === directory) return directory
  }
}

const resolution = {
  workerd: { platform: "browser", conditions: ["workerd", "worker", "browser"] },
  node: { platform: "node", conditions: [] },
  bun: { platform: "node", conditions: ["bun"] }
}

const settings = (host, vibeRoot) => ({
  absWorkingDir: repoRoot,
  bundle: true,
  write: false,
  ...resolution[host],
  format: "esm",
  target: "es2022",
  external: ["node:*", "bun:*", "cloudflare:*"],
  logLevel: "silent",
  plugins: [vibelang({ root: packageDirectory(vibeRoot) })]
})

/** Bundles as `browser-check.mjs` does, and keeps the map; host modules stay external so the host answers for them. */
export const bundle = async (host, { contents, entry }, vibeRoot = entry ?? repoRoot) => {
  const result = await esbuild.build({
    ...settings(host, vibeRoot),
    ...(entry === undefined ? { stdin: { contents, resolveDir: repoRoot, loader: "js" } } : { entryPoints: [entry] }),
    outfile: join(repoRoot, "out.js"),
    sourcemap: "external",
    sourcesContent: false
  })
  const text = (suffix) => result.outputFiles.find((file) => file.path.endsWith(suffix)).text
  return { code: text("out.js"), map: JSON.parse(text(".map")) }
}

/** What a consumer importing one name gets, for each name: one build, one tree-shaken bundle per name. */
export const bundleEach = async (host, entry, names) => {
  const { plugins, ...rest } = settings(host, entry)
  const single = {
    name: "single-export",
    setup: (build) => {
      build.onResolve({ filter: /^only:/ }, ({ path }) => ({ path: path.slice(5), namespace: "only" }))
      build.onLoad({ filter: /.*/, namespace: "only" }, ({ path }) => ({
        contents: `export { ${path} } from ${JSON.stringify(entry)}`,
        resolveDir: repoRoot
      }))
    }
  }
  const result = await esbuild.build({
    ...rest,
    plugins: [single, ...plugins],
    entryPoints: names.map((name, index) => ({ in: `only:${name}`, out: String(index) })),
    outdir: join(repoRoot, "out")
  })
  return new Map(result.outputFiles.map((file) => [names[Number(/(\d+)\.js$/.exec(file.path)[1])], file.text]))
}
