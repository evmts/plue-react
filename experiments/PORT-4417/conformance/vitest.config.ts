/**
 * Runs `@smthrs/platform-node`'s own filesystem suites, unmodified, against
 * either executor. `PORT4417_PACKAGE` is a copy of the package directory and
 * `PORT4417_EXECUTOR` is `helper` (default), `in-process`, or the negative
 * control `path-based`.
 *
 * `PORT4417_IGNORE_SPAWN_COUNTS=1` drops the assertions that count helper
 * processes. They state a cost of the current design, an in-process executor
 * starts none, and each one hides the behavioral assertions after it.
 */
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

const root = process.env.PORT4417_PACKAGE!
const executor = process.env.PORT4417_EXECUTOR ?? "helper"
const ignoreSpawnCounts = process.env.PORT4417_IGNORE_SPAWN_COUNTS === "1"
const spawnCount = /^\s*expect\(AtomicFileSystem\.helperSpawns\(\) - before\)\.toBe\(.*\)$/gm
const real = join(root, "src/AtomicFileSystem.ts")
const local = (name: string) => fileURLToPath(new URL(name, import.meta.url))
const shims: Record<string, string> = {
  "in-process": local("./AtomicFileSystem.shim.ts"),
  "path-based": local("./PathBased.shim.ts")
}

export default defineConfig({
  root,
  plugins: [{
    name: "port-4417-executor",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "port-4417:real") return real
      // One copy of the package: the experiment builds on the module under test.
      if (source === "@smthrs/platform-node") return "\0port-4417:package"
      const fromTest = importer?.startsWith(join(root, "test")) === true
      return fromTest && source.endsWith("src/AtomicFileSystem.ts") ? shims[executor] : undefined
    },
    transform(code, id) {
      return ignoreSpawnCounts && id.startsWith(join(root, "test")) ? code.replace(spawnCount, "") : undefined
    },
    load(id) {
      return id === "\0port-4417:package"
        ? `import * as AtomicFileSystem from ${JSON.stringify(real)}
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
export const NodeHost = { AtomicFileSystem, NodeFileSystem }`
        : undefined
    }
  }],
  // The kernel's published contract tests must share this runner's vitest.
  resolve: {
    alias: ["vitest", "@effect/vitest"].map((name) => ({
      find: new RegExp(`^${name}$`),
      replacement: fileURLToPath(import.meta.resolve(name))
    }))
  },
  server: { fs: { strict: false } },
  test: {
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: { enabled: false },
    server: { deps: { inline: [/@smthrs\/kernel\/dist\/.*test/] } }
  }
})
