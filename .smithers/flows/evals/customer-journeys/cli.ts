import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("../../../../packages/ci/bin/smithers-ci.mjs", import.meta.url))

// Only these fixed argv arrays can reach the product. Never evaluate model text.
export const operations = {
  inventory: { args: ["inventory"], exit: 0, includes: ["checks.yml:publish", "checks.yml:unit", "acme/publish"] },
  json: { args: ["inventory", "--json"], exit: 0, includes: ["checks.yml:publish", "checks.yml:unit", "acme/publish"] },
  github: { args: ["setup", "--check"], exit: 1, includes: [".github/workflows/smithers-ci.yml"] },
  hosted: {
    args: ["setup", "--hosted", "--check"],
    exit: 1,
    includes: [".smithers/workflows/ci.ts", ".smithers/factory.json"]
  },
  apply: { args: ["apply", "--check"], exit: 1, includes: ["NOT-REPRODUCED.txt"] },
  reports: { args: ["report", "list", "--json"], exit: 0, includes: ["[]"] }
} as const
export type Operation = keyof typeof operations

export function accepts(op: Operation, reply: string) {
  const words = reply.trim().split(/\s+/)
  const args = operations[op].args
  return words.shift() === "smithers-ci" && words.length === args.length &&
    (words.every((word, i) => word === args[i]) ||
      (op === "hosted" && words.join(" ") === "setup --check --hosted"))
}

const workflow = `name: Verify
on: [push]
jobs:
  unit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: node --test
  publish:
    runs-on: ubuntu-latest
    needs: unit
    steps:
      - uses: acme/publish@v2
`

export function execute(op: Operation, reply: string) {
  if (!accepts(op, reply)) throw new Error("Command did not match the requested read-only operation")
  const root = mkdtempSync(join(tmpdir(), "smithers-customer-"))
  try {
    const cwd = join(root, "example")
    const env = { PATH: process.env.PATH, HOME: root, XDG_STATE_HOME: join(root, "state"), GIT_CONFIG_NOSYSTEM: "1" }
    mkdirSync(join(cwd, ".github/workflows"), { recursive: true })
    mkdirSync(env.XDG_STATE_HOME, { mode: 0o700 })
    writeFileSync(join(cwd, ".github/workflows/checks.yml"), workflow)
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        name: "example",
        private: true,
        scripts: { test: "node --test", build: "tsc -p tsconfig.json" }
      })
    )
    const git = (...args: Array<string>) => execFileSync("git", args, { cwd, env, encoding: "utf8", timeout: 10_000 })
    git("init", "--quiet", "-b", "main")
    git("add", ".")
    git("-c", "user.name=Fixture", "-c", "user.email=eval@example.invalid", "commit", "-qm", "Fixture")
    const { args, exit, includes } = operations[op]
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 })
    if (result.error) throw result.error
    if (git("status", "--porcelain", "--untracked-files=all")) throw new Error("Preview changed the checkout")
    if (result.status !== exit || !includes.every((text) => (result.stdout + result.stderr).includes(text))) {
      throw new Error(`Unexpected CLI result for ${op} (exit ${result.status}): ${result.stderr.slice(0, 300)}`)
    }
    // Drop generated shell wrappers, which are irrelevant to the inventory decision.
    const stdout = op === "json"
      ? JSON.stringify(JSON.parse(result.stdout), (key, value) => key === "runner" ? undefined : value)
      : result.stdout
    return { command: reply.trim(), exit: result.status, stdout, stderr: result.stderr }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
