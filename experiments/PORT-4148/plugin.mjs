import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { analyzeModule } from "./analyze.mjs"
import { compiler, inside, sources } from "./compile.mjs"
import { instrument } from "./instrument.mjs"

export const digest = (text) => createHash("sha256").update(text).digest("hex")

/** Add to a Vitest config to record behaviour. `plugins` are the project's own transforms, e.g. () => [vibelang()]. */
export async function behavior({ root = process.cwd(), plugins = () => [] } = {}) {
  const c = await compiler(root, plugins())
  const paths = sources(root)
  const { project, skipped } = await c.project(paths)
  await c.close()
  const closures = {}
  for (const [k, n] of project.eligibility()) if (!n.why) closures[k] = [...project.closure([k]).consts]
  mkdirSync(join(root, ".behavior"), { recursive: true })
  writeFileSync(join(root, ".behavior/closures.json"), JSON.stringify({ run: randomUUID(), closures }))
  writeFileSync(join(root, ".behavior/skipped.json"), JSON.stringify(skipped))
  // The verdict later compares each edit with exactly what ran here.
  writeFileSync(join(root, ".behavior/modules.json"), JSON.stringify([...project.modules].map(([p, m]) => [p, digest(readFileSync(join(root, p))), m.code])))
  return {
    name: "behavior", enforce: "post",
    config: () => ({ test: { setupFiles: [fileURLToPath(new URL("./setup.mjs", import.meta.url))] } }),
    transform(code, id) {
      const path = inside(root, id)
      const known = path && project.modules.get(path)
      if (!path || path.startsWith("node_modules/") || /\.(test|spec)\./.test(path)) return
      // Helpers and data files are not taken apart. Knowing who loaded them is enough.
      if (!known || !path.startsWith("src/")) return { code: `globalThis.__behavior.loaded(${JSON.stringify(path)});${code}`, map: null }
      const m = analyzeModule(path, code)
      if ([...m.decls.values()].some((d) => known.decls.get(d.name)?.hash !== d.hash)) throw new Error("Transform of " + path + " is not reproducible")
      return { code: instrument(m, project), map: null }
    }
  }
}
