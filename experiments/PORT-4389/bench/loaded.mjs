/**
 * Checks the closure against what Node really loads.
 *
 *   node bench/loaded.mjs <installed project directory>
 *
 * Imports every package a flow of that project may import, in a process that
 * records each file the module loader opens, and asks whether the file's
 * package was in the closure. A package outside it is a dependency nobody
 * declared: a change there would be missed.
 */
import { createRequire, registerHooks } from "node:module"
import { realpathSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Effect, platform } from "../src/base.ts"
import { locate, measuring } from "../src/dependencies.ts"

const root = realpathSync(process.argv[2])
const names = process.argv.slice(3)
const located = await Effect.runPromise(locate(root).pipe(Effect.provide(platform)))
const measure = measuring(located)
const packageOf = (specifier) => specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/")

let opened = new Set()
registerHooks({
  resolve: (specifier, context, next) => {
    const found = next(specifier, context)
    if (found.url.startsWith("file:")) opened.add(fileURLToPath(found.url))
    return found
  }
})
const require = createRequire(join(root, "package.json"))
/** `name@version` of the package that owns a file, whichever installer laid it out. */
const owner = (file) => {
  const parts = relative(root, file).split(sep)
  const at = parts.lastIndexOf("node_modules")
  if (at === -1) return undefined
  const name = parts[at + 1].startsWith("@") ? parts.slice(at + 1, at + 3).join("/") : parts[at + 1]
  const directory = join(root, ...parts.slice(0, at + 1), name)
  return `${name}@${require(join(directory, "package.json")).version}`
}

let files = 0
let undeclared = 0
const loadedBy = new Map()
for (const specifier of names) {
  const measured = measure({ directories: [""], specifiers: [specifier], host: [], project: "" })
  if (measured._tag === "Whole") {
    console.log(`${specifier}: whole lockfile, ${measured.reason}`)
    continue
  }
  const inside = new Set(
    Object.values(measured.closure.entries).map(({ name, version }) => `${name}@${version.replace(/ \(patch.*$/, "")}`)
  )
  opened = new Set()
  let failure = ""
  try {
    await import(pathToFileURL(require.resolve(specifier)).href)
  } catch {
    try {
      await import(import.meta.resolve(specifier, pathToFileURL(join(root, "package.json"))))
    } catch (cause) {
      failure = ` (stopped early: ${String(cause.message).split("\n")[0].slice(0, 90)})`
    }
  }
  const owners = new Set([...opened].map(owner).filter((found) => found !== undefined))
  const outside = [...owners].filter((found) => !inside.has(found))
  loadedBy.set(specifier, { inside, owners })
  files += opened.size
  undeclared += outside.length
  console.log(
    `${specifier}: ${opened.size} files from ${owners.size} packages, closure ${inside.size}, outside it: ${outside.join(", ") || "none"}${failure}`
  )
}
// The check has to be able to fail: judge each load by its neighbour's closure.
const measured = [...loadedBy.values()]
const caught = measured.filter(({ owners }, index) =>
  [...owners].some((found) => !measured[(index + 1) % measured.length].inside.has(found))
).length
console.log(`control: ${caught} of ${measured.length} loads fall outside another package's closure`)
console.log({ record: located.installed?.[0], specifiers: names.length, files, undeclared })
