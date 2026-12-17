// Run from a Smithers checkout with the development dependencies installed.
// Two one-slot CLI processes start with empty caches. Each requests both
// targets. Fixed sleeps model time spent waiting, without saturating the CPU.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const cli = resolve(import.meta.dirname, "../../smithers/build/build-cli/src/main.js")
const labels = ["a", "b"]
const declaration = 'import { Smithers as S } from "@smthrs/targets"\n'

async function workspace(root) {
  await mkdir(root)
  await writeFile(join(root, "WORKSPACE.ts"), declaration + `
export const Workspace = S.Workspace("overlap", {
  repository: "git+https://example.invalid/overlap.git",
  cache: S.Cache({ directory: ".flows" }),
  host: S.Host({ bins: ["sh"] })
})
`)
  const targets = []
  for (const name of labels) {
    await writeFile(join(root, name + ".in"), name + "\n")
    targets.push(`${name}: S.Shell.Build({
      shell: "sleep 1.5; cat ${name}.in > ${name}.out",
      data: [S.file("//${name}.in")],
      outFiles: ["${name}.out"],
      sandbox: "none"
    })`)
  }
  await writeFile(join(root, "PACKAGE.ts"), declaration + `
export const Package = S.Package({ targets: { ${targets.join(", ")} } })
`)
}

function build(cwd, cache, enabled) {
  return new Promise((resolveBuild, reject) => {
    const { HOME, PATH, TMPDIR } = process.env
    const proc = spawn(process.execPath, [
      cli, "build", "//:a", "//:b", "--workspace", cwd, "--cache-dir", cache, "--jobs", "1", "--ui", "plain"
    ], {
      cwd,
      timeout: 60000,
      env: {
        HOME, PATH, TMPDIR, TERM: "dumb",
        SMITHERS_CI_PRIORITY: "//:a\n//:b",
        SMITHERS_COBUILD_CONTEXT: enabled ? "overlap" : undefined
      }
    })
    let output = ""
    proc.stdout.on("data", (chunk) => output += chunk)
    proc.stderr.on("data", (chunk) => output += chunk)
    proc.on("error", reject)
    proc.on("close", (code) => {
      const count = output.match(/\bran: (\d+)/)
      if (code === 0 && count) resolveBuild(Number(count[1]))
      else reject(new Error(output || "CLI exited without reporting a result"))
    })
  })
}

async function pair(enabled) {
  const dir = await mkdtemp(join(tmpdir(), "smithers-local-overlap-"))
  const roots = [join(dir, "one"), join(dir, "two")]
  try {
    for (const root of roots) await workspace(root)
    const start = performance.now()
    const results = await Promise.allSettled(roots.map((root) => build(root, join(dir, "cache"), enabled)))
    const elapsedMs = Math.round(performance.now() - start)
    const ran = results.map((result) => {
      if (result.status === "rejected") throw result.reason
      return result.value
    })
    for (const root of roots) {
      for (const name of labels) assert.equal(await readFile(join(root, name + ".out"), "utf8"), name + "\n")
    }
    console.log(JSON.stringify({ enabled, elapsedMs, ran, duplicateExecutions: ran[0] + ran[1] - labels.length }))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

for (const enabled of [false, true, true, false]) await pair(enabled)
