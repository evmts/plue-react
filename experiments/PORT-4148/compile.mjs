// Run source through the project's own Vite plugins, stopping before Vitest rewrites imports.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { createServer } from "vite"
import { analyzeModule, Project } from "./analyze.mjs"

const module_ = /\.(?:[cm]?[jt]s|vibe)$/
export function sources(root, dirs = ["src", "test"]) {
  const out = []
  const walk = (d) => { for (const n of readdirSync(join(root, d)).sort()) { const p = d + "/" + n; if (statSync(join(root, p)).isDirectory()) walk(p); else if (module_.test(n) && !/\.d\.ts$/.test(n)) out.push(p) } }
  for (const d of dirs) if (existsSync(join(root, d))) walk(d)
  return out
}

export async function compiler(root, plugins) {
  // Our plugin runs after every user transform and before Vite resolves imports, which replay does not need.
  const captured = new Map()
  const done = new Error("captured")
  const capture = { name: "behavior-capture", enforce: "post", transform(code, id) { captured.set(id, code); throw done } }
  const server = await createServer({ root, configFile: false, logLevel: "silent", plugins: [...plugins, capture], appType: "custom",
    server: { middlewareMode: true, watch: null, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true } })
  const container = server.environments.ssr.pluginContainer
  return {
    async module(path, text) {
      const id = join(root, path)
      captured.delete(id)
      if (text === undefined) {
        // A plugin such as VibeLang compiles while loading, from the file on disk.
        const loaded = await container.load(id)
        text = typeof loaded === "string" ? loaded : loaded?.code ?? readFileSync(id, "utf8")
      }
      try { await container.transform(text, id) } catch (e) { if (!captured.has(id)) throw e }
      return analyzeModule(path, captured.get(id))
    },
    /** Files that do not compile here are left out, and a change to one falls back to every test that loaded it. */
    async project(paths) {
      const modules = new Map()
      const skipped = []
      for (const p of paths) { try { modules.set(p, await this.module(p)) } catch (e) { skipped.push([p, String(e.message).slice(0, 120)]) } }
      return { project: new Project(modules), skipped }
    },
    close: () => server.close()
  }
}
export const inside = (root, id) => { const p = relative(root, id.split("?")[0]); return p.startsWith("..") ? undefined : p.replaceAll("\\", "/") }
