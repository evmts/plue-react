import * as Target from "@smthrs/targets/Target"
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { parse } from "yaml"
import { bunFiles } from "../../src/live/BunSetup.ts"
import { setup } from "../../src/live/Setup.vibe"
import { git, repository } from "../native/repo.ts"

const roots: string[] = []
const env = { PATH: process.env.PATH }
const pkg = {
  private: true,
  workspaces: ["packages/*"],
  scripts: { postinstall: "touch ran-install", "test:web": "bun run tests/web.ts" }
}
const project = (files: Record<string, string> = {}) => {
  const root = repository({
    "package.json": JSON.stringify(pkg, null, 2) + "\n",
    "bun.lock": "{}",
    "packages/a/package.json": JSON.stringify({ name: "a" }),
    ...files
  })
  roots.push(root)
  return root
}
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe("setup --bun", () => {
  it("previews without evaluating the checkout and generates once, including a read-only GitHub job", async () => {
    const root = project()
    const read = (path: string) => readFileSync(join(root, path), "utf8")
    expect(await setup(["--bun", "--check"], root, env)).toBe(1)
    expect(git(root, "status", "--porcelain")).toBe("")
    expect(await setup(["--bun"], root, env)).toBe(0)
    const scripts = JSON.parse(read("package.json")).scripts
    expect(scripts.postinstall).toBe(pkg.scripts.postinstall)
    expect(scripts.all).toBe(".smithers/node_modules/.bin/smithers-build")
    for (const task of ["build", "lint", "test", "dev"]) {
      expect(scripts[task]).toBe("bun run all build //.smithers:" + task)
    }
    expect(Object.hasOwn(scripts, "smithers")).toBe(false)
    expect(read(".smithers/WORKSPACE.ts")).toContain("S.Runtime.Bun")
    expect(read(".smithers/PACKAGE.ts")).toContain("S.Shell.Build")
    expect(read(".smithers/README.md")).toContain("bun run build")
    expect(read(".smithers/README.md")).toContain("bun run test:web")
    expect(read(".smithers/README.md")).not.toContain("bun run test:affected")
    const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
    expect(JSON.parse(read(".smithers/package.json")).dependencies).toEqual({
      "@smthrs/build-cli": version,
      "@smthrs/targets": version
    })
    const job = parse(read(".github/workflows/smithers-ci.yml"))
    expect(job.permissions).toEqual({ contents: "read" })
    expect(job.jobs.workspace.steps).toContainEqual({ uses: "./.github/actions/setup-smithers" })
    expect(job.jobs.workspace.steps).toContainEqual({ run: "bun run build" })
    expect(read(".github/actions/setup-smithers/action.yml")).toContain("--frozen-lockfile --ignore-scripts")
    expect(existsSync(join(root, "ran-install"))).toBe(false)
    writeFileSync(join(root, ".smithers/bun.lock"), "{}")
    git(root, "add", "--all")
    expect(await setup(["--bun"], root, env)).toBe(0)
    expect(await setup(["--check", "--bun"], root, env)).toBe(0)
    expect(git(root, "diff")).toBe("")
  })

  it("keeps colliding documentation commands and their dependencies separate", async () => {
    const root = project({
      "package.json": JSON.stringify({ ...pkg, workspaces: ["documenter_web", "web", "documenter"] }),
      "documenter_web/package.json": JSON.stringify({ name: "one", scripts: { doc: "first" } }),
      "web/package.json": JSON.stringify({ name: "two", scripts: { "doc:documenter": "second" } }),
      "documenter/package.json": JSON.stringify({ name: "three", scripts: { doc: "third" } })
    })
    expect(await setup(["--bun"], root, env)).toBe(0)
    mkdirSync(join(root, "node_modules/@smthrs"), { recursive: true })
    symlinkSync(fileURLToPath(new URL("../../node_modules/@smthrs/targets", import.meta.url)),
      join(root, "node_modules/@smthrs/targets"))
    const { Package: tasks } = await import(join(root, ".smithers/PACKAGE.ts"))
    const first = Target.metadata(tasks.doc_documenter_web)
    const second = Target.metadata(tasks.doc_documenter_web_2)
    expect(first.attrs).toMatchObject({ args: ["run", "--cwd", "documenter_web", "doc"] })
    expect(second.attrs).toMatchObject({ args: ["run", "--cwd", "web", "doc:documenter"] })
    expect(first.dependencies).toContain(tasks.build_documenter_web)
    expect(second.dependencies).toContain(tasks.doc_extractor_web)
    expect(Target.metadata(tasks.doc_documenter).dependencies).toContain(tasks.doc_documenter_web_2)
    expect(Target.metadata(tasks.doc_documenter_2).attrs).toMatchObject({ args: ["run", "--cwd", "documenter", "doc"] })
  })

  it("preserves owner workflows and unrelated scripts, including CRLF", async () => {
    const root = project({
      ".github/workflows/required.yaml": "name: CI\n",
      "package.json": JSON.stringify(pkg, null, 2).replaceAll("\n", "\r\n")
    })
    expect(await setup(["--bun"], root, env)).toBe(0)
    expect(readFileSync(join(root, "package.json"), "utf8")).not.toMatch(/(?<!\r)\n/)
    expect(git(root, "diff", "--", ".github/workflows")).toBe("")
    expect(existsSync(join(root, ".github/workflows/smithers-ci.yml"))).toBe(false)
  })

  it("leaves a concurrent edit to package.json intact", async () => {
    const root = project()
    const manifest = join(root, "package.json")
    const progress = vi.spyOn(console, "log").mockImplementation((line) => {
      if (line === "Added .smithers/WORKSPACE.ts") writeFileSync(manifest, "concurrent edit")
    })
    try {
      expect(await setup(["--bun"], root, env)).toBe(4)
      expect(readFileSync(manifest, "utf8")).toBe("concurrent edit")
    } finally {
      progress.mockRestore()
    }
  })

  it("refuses collisions, symlinks and ambiguous modes before edits", async () => {
    const root = project({ ".github/workflows/smithers-ci.yml": "name: required\n" })
    expect(await setup(["--bun", "--hosted"], root, env)).toBe(2)
    expect(await setup(["--bun"], root, env)).toBe(4)
    expect(git(root, "status", "--porcelain")).toBe("")
    const linked = project()
    symlinkSync(".git", join(linked, ".smithers"), "dir")
    expect(await setup(["--bun"], linked, env)).toBe(4)
    expect(git(linked, "diff")).toBe("")
    expect(existsSync(join(linked, ".git/WORKSPACE.ts"))).toBe(false)
  })

  it("rejects missing locks, unsafe workspace patterns and existing commands", () => {
    const tracked = ["package.json", "bun.lock"]
    for (
      const input of [{}, { ...pkg, workspaces: ["../other"] }, { ...pkg, workspaces: [1] }, { ...pkg, scripts: [] }, {
        ...pkg,
        scripts: { build: "custom" }
      }]
    ) {
      expect(() => bunFiles(tracked, JSON.stringify(input), undefined, "local")).toThrow()
    }
    expect(() => bunFiles([], undefined, undefined, "local")).toThrow()
    expect(() => bunFiles(tracked, JSON.stringify(pkg), "WORKSPACE.ts", "local")).toThrow()
    expect(bunFiles(tracked, JSON.stringify({ workspaces: ["packages/a"] }), undefined, "local").at(-1)?.content)
      .toContain("bun run all")
  })
})

describe("explicit Bun workflow wiring", () => {
  const path = ".github/workflows/check.yml"
  const job = `on: [pull_request]
permissions:
  contents: read
jobs:
  other:
    uses: org/repo/.github/workflows/unit.yml@main
  test:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
        if: steps.gate.outputs.run == 'true'
        with:
          bun-version: 1.3.14
      - run: bun run test
`
  const args = ["--bun", "--workflow=check.yml"]
  it("edits only the requested step and preserves its gate on rerun", async () => {
    const root = project({ [path]: job })
    expect(await setup([...args, "--check"], root, env)).toBe(1)
    expect(git(root, "status", "--porcelain")).toBe("")
    expect(await setup(args, root, env)).toBe(0)
    expect(readFileSync(join(root, path), "utf8")).toBe(
      job.replace("oven-sh/setup-bun@v2", "./.github/actions/setup-smithers").replace(
        "        with:\n          bun-version: 1.3.14\n",
        ""
      )
    )
    expect(await setup([...args, "--check"], root, env)).toBe(0)
  })
  it("refuses dangerous contexts, unsupported inputs and missing paths before writing", async () => {
    for (
      const text of [
        job.replace("read", "write"),
        job.replace("pull_request", "pull_request_target"),
        job.replace("1.3.14", "latest"),
        job.replace("actions/checkout", "other/checkout"),
        job.replace("checkout@v4", "checkout@v4\n        with:\n          path: source"),
        job.replace("checkout@v4", "checkout@v4\n        with:\n          path: $PATH"),
        job.replace("1.3.14", "1.3.14\n          no-cache: true"),
        job.replace("oven-sh/setup-bun", "other/action"),
        job.replace("@v2", "@v2 # keep")
      ]
    ) {
      const root = project({ [path]: text })
      expect(await setup(args, root, env)).toBe(4)
      expect(git(root, "status", "--porcelain")).toBe("")
    }
    const root = project()
    expect(await setup(args, root, env)).toBe(4)
    expect(await setup(["--bun", "--workflow=../bad.yml"], root, env)).toBe(2)
    expect(await setup(["--workflow=check.yml"], root, env)).toBe(2)
    expect(git(root, "status", "--porcelain")).toBe("")
  })
})
