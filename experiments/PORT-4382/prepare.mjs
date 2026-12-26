// Copies the harness source from this checkout into .work/, twice: once
// unchanged ("original") and once with current-stack/overlap.patch applied
// ("overlap"). Nothing outside .work/ is written, and the copies are what the
// tests, the benchmark and the demo import.
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const source = join(here, "../../packages/smithers/agent/harness")
const patch = join(here, "current-stack/overlap.patch")

/** Prepares both copies; does nothing when they already match this checkout. */
export const prepare = () => {
  const digest = createHash("sha256")
    .update(readFileSync(join(source, "src/Sandbox.ts")))
    .update(readFileSync(patch))
    .digest("hex")
  const stamp = join(here, ".work/stamp")
  if (existsSync(stamp) && readFileSync(stamp, "utf8") === digest) return
  for (const arm of ["original", "overlap"]) {
    const target = join(here, ".work", arm)
    mkdirSync(target, { recursive: true })
    cpSync(join(source, "src"), join(target, "src"), { recursive: true, force: true })
    writeFileSync(join(target, "package.json"), "{\"type\":\"module\"}\n")
  }
  const applied = spawnSync("patch", ["-p1", "--batch", "-d", join(here, ".work/overlap/src"), "-i", patch], {
    encoding: "utf8"
  })
  if (applied.status !== 0) throw new Error(`overlap.patch did not apply:\n${applied.stdout}${applied.stderr}`)
  writeFileSync(stamp, digest)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  prepare()
  console.log("prepared .work/original and .work/overlap")
}
