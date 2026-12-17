import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"

export const packageDir = dirname(import.meta.dirname)

// Literal URLs give the build graph a file edge from each test that reads these pages,
// including the suites that discover them by walking docs/ at runtime.
export const toolGuide = new URL("../docs/reference/typescript-tools.md", import.meta.url)
export const homepage = new URL("../docs/splash/index.html", import.meta.url)

export const read = (path: string | URL): string =>
  readFileSync(typeof path === "string" ? join(packageDir, path) : path, "utf8")
