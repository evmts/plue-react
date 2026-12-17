/** Ship the compiler ABI without the VibeLang model and database adapters. */
import { createHash } from "node:crypto"
import { glob, readFile, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { dirname, join, relative, sep } from "node:path"
import { build } from "esbuild"
import ts from "typescript"
import flows from "../package.json" with { type: "json" }

const runtime = "vibelang-runtime"
const bridge = "core-native.cjs"

// Core has module-local state (including the continuation and service maps).
// Initialize it once per exact bundle and Effect instance across packages and
// both module systems. The generated code still imports Effect from the host.
const sharedCore = `
  import { succeed } from "effect/Effect"
  const key = Symbol.for("@smthrs/vibe-core/__BUNDLE_DIGEST__")
  if (!Object.hasOwn(globalThis, key)) Object.defineProperty(globalThis, key, { value: new WeakMap() })
  const instances = globalThis[key]
  if (!instances.has(succeed)) instances.set(succeed, require("./core.js"))
  export default instances.get(succeed)
`

const bundleCore = async (version) => {
  version ??= flows.dependencies[runtime]
  const entry = fileURLToPath(import.meta.resolve("vibelang-runtime/internal"))
  const root = dirname(dirname(entry))
  const installed = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
  if (installed.name !== runtime || installed.version !== version || installed.license !== "MIT") {
    throw new Error(`Expected MIT-licensed ${runtime}@${version}`)
  }
  const license = await readFile(join(root, "LICENSE"), "utf8")
  const result = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    packages: "external",
    platform: "neutral",
    target: "node22.19",
    format: "esm",
    write: false,
    metafile: true,
    banner: { js: `/*! ${runtime}@${version}\n${license}*/` },
    plugins: [{
      name: "shared-vibe-core",
      setup(build) {
        build.onLoad({ filter: /core-native\.cjs$/ }, ({ path }) =>
          path === join(root, "dist", bridge) ? { contents: sharedCore, resolveDir: dirname(path) } : undefined)
      }
    }]
  })
  const [output] = Object.values(result.metafile.outputs)
  for (const { path } of output.imports) {
    if (!path.startsWith("effect/")) throw new Error(`Unexpected VibeLang core dependency: ${path}`)
  }
  const code = result.outputFiles[0].text
  if (!code.includes("__BUNDLE_DIGEST__")) throw new Error("Missing VibeLang core bridge")
  const digest = createHash("sha256").update(code).digest("hex")
  return code.replace("__BUNDLE_DIGEST__", digest)
}

/** Redirect generated imports in the staged copy only. Refuse new runtime surfaces. */
export const stageVibeRuntime = async (staged, manifest) => {
  const dist = join(staged, "dist")
  const target = join(dist, "vibe-core.js")
  let found = false
  for await (const file of glob("{dist,bin}/**/*.{js,mjs,cjs,ts,mts,cts}", { cwd: staged })) {
    const path = join(staged, file)
    const text = await readFile(path, "utf8")
    if (!text.includes(runtime)) continue
    let result = text
    for (const { fileName, pos, end } of ts.preProcessFile(text, true, true).importedFiles.reverse()) {
      if (fileName !== runtime && !fileName.startsWith(runtime + "/")) continue
      // SmithersError's matcher is also exported by the internal ABI.
      const matcher = fileName === runtime && manifest.name === "@smthrs/errors" &&
        (text.includes('import { $schemaErrorMatcher } from "vibelang-runtime"') ||
          text.includes('require("vibelang-runtime")') && text.includes(".$schemaErrorMatcher"))
      // Only compiler output can be rewritten. A bin or a bundled adapter
      // with an external runtime edge would fail in a clean consumer.
      const generated = /^dist\/(esm|cjs)\/.+\.js$/.test(file.split(sep).join("/"))
      if (!generated || (!matcher && fileName !== runtime + "/internal")) {
        throw new Error(`Unsupported VibeLang runtime import in ${file}: ${fileName}`)
      }
      const specifier = relative(dirname(path), target).split(sep).join("/")
      result = result.slice(0, pos) + JSON.stringify(specifier) + result.slice(end + 2)
    }
    if (result !== text) {
      found = true
      await writeFile(path, result)
    }
  }
  if (found) {
    const code = await bundleCore(manifest.dependencies?.[runtime] ?? manifest.devDependencies?.[runtime])
    await writeFile(target, code, { flag: "wx" })
  }
}
