import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

/** Builds the site once before the first test, as a release does, so no test reads an old `dist/`. */
export default function build(): void {
  execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--logLevel", "warn"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    stdio: "inherit",
    timeout: 180_000,
  })
}
