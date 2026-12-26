/**
 * Bundles the UNMODIFIED Cobuild modules of a Smithers checkout into
 * `generated/cobuild.mjs`, so every arm of the pilot coordinates through the
 * product's own session, lease and local store.
 *
 *   SMITHERS_SOURCE=/path/to/smithers node bundle.mjs
 */
import { build } from "esbuild"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const source = resolve(process.env.SMITHERS_SOURCE ?? "")
const internal = join(source, "packages/smithers/build/build-cli/src/internal")
if (!process.env.SMITHERS_SOURCE || !existsSync(join(internal, "Cobuild.ts"))) {
  console.error("set SMITHERS_SOURCE to a smithersai/smithers source tree")
  process.exit(2)
}

// The workspace packages this graph reaches live one or two levels below packages/smithers.
const packages = new Map()
const scan = (directory, depth) => {
  const manifest = join(directory, "package.json")
  if (existsSync(manifest)) {
    const json = JSON.parse(readFileSync(manifest, "utf8"))
    if (json.name?.startsWith("@smthrs/")) packages.set(json.name, { directory, exports: json.exports ?? {} })
  }
  if (depth === 0) return
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== "node_modules") scan(join(directory, entry.name), depth - 1)
  }
}
scan(join(source, "packages"), 3)

const pick = (target) => {
  while (target !== null && typeof target === "object") target = target.import ?? target.default ?? Object.values(target)[0]
  return target
}
const workspace = {
  name: "smithers-workspace",
  setup(context) {
    context.onResolve({ filter: /^@smthrs\// }, ({ path }) => {
      const [scope, name, ...rest] = path.split("/")
      const found = packages.get(`${scope}/${name}`)
      const target = found && pick(found.exports[rest.length === 0 ? "." : `./${rest.join("/")}`])
      return target ? { path: resolve(found.directory, target) } : { errors: [{ text: `no workspace export for ${path}` }] }
    })
    // Third-party packages resolve from this pilot, not from the checkout.
    context.onResolve({ filter: /^[^./]/ }, ({ path, pluginData, kind }) =>
      pluginData === "here" || path.startsWith("node:") || path.startsWith("@smthrs/")
        ? undefined
        : context.resolve(path, { resolveDir: here, kind, pluginData: "here" }))
  }
}

mkdirSync(join(here, "generated"), { recursive: true })
await build({
  stdin: {
    contents: [
      `export { openSession, defaultSettings } from ${JSON.stringify(join(internal, "Cobuild.ts"))}`,
      `export { startLease } from ${JSON.stringify(join(internal, "CobuildLease.ts"))}`,
      `export { openLocalStore } from ${JSON.stringify(join(internal, "CobuildLocalStore.ts"))}`,
      `export { cobuildKeyFor, newOwnerNonce } from ${JSON.stringify(join(internal, "CobuildProtocol.ts"))}`
    ].join("\n"),
    resolveDir: here
  },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: join(here, "generated/cobuild.mjs"),
  plugins: [workspace],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: "error"
})
const digests = {}
for (const name of readdirSync(internal).filter((name) => /^Cobuild.*\.ts$/.test(name)).sort()) {
  digests[name] = createHash("sha256").update(readFileSync(join(internal, name))).digest("hex")
}
writeFileSync(join(here, "generated/source.json"), JSON.stringify(digests, null, 2) + "\n")
console.log(JSON.stringify(digests, null, 2))
