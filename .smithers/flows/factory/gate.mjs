import { tmpdir } from "node:os"
import { execFile } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, readFileSync, symlinkSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
const command = promisify(execFile)
const workspace = `import { Smithers as S } from "@smthrs/targets"
const packageJson = S.file("//package.json")
export const Workspace = S.Workspace("factory", {
  repository: "git+https://github.com/smithersai/smithers.git",
  cache: S.Cache({ directory: ".flows" }),
  runtime: S.Runtime.Node({ version: ">=22.19.0" }),
  packageManager: S.PackageManager.Pnpm({ manifest: packageJson, lockfile: S.file("//pnpm-lock.yaml") }),
  nodeModules: S.Npm.NodeModules({ packageJson })
})`
const declaration = `import { Smithers as S } from "@smthrs/targets"
const verify = S.NodeTest({
  runner: S.testRunner([S.file("//verify.test.mjs")]),
  srcs: [S.file("//verify.test.mjs"), S.file("//candidate.json")]
})
export const Package = S.Package({ targets: { verify } })`

/** Run a trusted check in a fresh workspace. The only candidate input is inert JSON. */
export async function gate(rows) {
  const root = mkdtempSync(join(tmpdir(), "smithers-gate-"))
  try {
    const targets = dirname(fileURLToPath(import.meta.resolve("@smthrs/targets/package.json")))
    const cli = fileURLToPath(import.meta.resolve("@smthrs/build-cli/package.json"))
    const bin = JSON.parse(readFileSync(cli, "utf8")).bin["smithers-build"]
    mkdirSync(join(root, "node_modules/@smthrs"), { recursive: true })
    symlinkSync(targets, join(root, "node_modules/@smthrs/targets"), "dir")
    writeFileSync(join(root, "WORKSPACE.ts"), workspace)
    writeFileSync(join(root, "PACKAGE.ts"), declaration)
    writeFileSync(
      join(root, "package.json"),
      '{"name":"factory-check","type":"module","private":true,"packageManager":"pnpm@11.25.0","engines":{"node":">=22.19.0"}}'
    )
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
    writeFileSync(join(root, "candidate.json"), JSON.stringify(rows))
    copyFileSync(new URL("./verify.mjs", import.meta.url), join(root, "verify.test.mjs"))
    const start = performance.now()
    const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, CI: "true", NO_COLOR: "1" }
    try {
      await command(process.execPath, [join(dirname(cli), bin), "test", "//:verify", "--no-cache", "--jobs", "1"], {
        cwd: root,
        env,
        timeout: 120000,
        maxBuffer: 1048576
      })
    } catch (e) {
      const summary = (e.stdout + "\n" + e.stderr).replaceAll(root, ".").trim()
      throw new Error("Smithers CI //:verify failed (" + (e.code ?? "interrupted") + ") " + summary.slice(-1400))
    }
    return { target: "//:verify", ms: Math.round(performance.now() - start), count: rows.length }
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
}
