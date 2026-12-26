import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { workflowPath, workspacePath } from "../src/generate/Render.ts"
import { ciSteps } from "./generate/workflow.ts"

const nodeAction = "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020"
const releaseVersion: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version
const program = fileURLToPath(new URL("../bin/smithers-ci.mjs", import.meta.url))
const generated = [workflowPath, workspacePath]

const run = (cwd: string, command: string, args: ReadonlyArray<string>) => {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

/** A real git repository whose CI is a Justfile, with one commit. */
const repository = (): string => {
  const root = mkdtempSync(join(tmpdir(), "smithers-ci-apply-twice-"))
  writeFileSync(join(root, "justfile"), "ci: test\n\ntest:\n\techo ok\n")
  for (
    const args of [
      ["init", "-q", "."],
      ["add", "--all"],
      ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "c"]
    ]
  ) expect(run(root, "git", args).status).toBe(0)
  return root
}

describe("the real program, with a file where its directory goes", () => {
  it("says that .smithers is not a directory, and writes nothing", () => {
    const root = repository()
    try {
      writeFileSync(join(root, ".smithers"), "a file\n")
      for (
        const args of [["add", "--all"], ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "f"]]
      ) {
        expect(run(root, "git", args).status).toBe(0)
      }
      const outcome = run(root, process.execPath, [program, "apply"])
      expect(outcome.status, outcome.output).toBe(3)
      expect(outcome.output).toContain(`.smithers is not a directory, so ${workspacePath} cannot be written`)
      expect(outcome.output).not.toContain("already builds with Smithers build")
      expect(run(root, "git", ["status", "--porcelain"]).output).toBe("")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 180_000)
})

describe("the real program, applied twice", () => {
  let root: string
  let first: Readonly<Record<string, string>>
  const apply = (): Readonly<Record<string, string>> => {
    const outcome = run(root, process.execPath, [program, "apply"])
    expect(outcome.status, outcome.output).toBe(0)
    return Object.fromEntries(generated.map((path) => [path, readFileSync(join(root, path), "utf8")]))
  }

  beforeAll(() => {
    root = repository()
    first = apply()
  }, 180_000)
  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it("includes the generated workflow in the next inventory", () => {
    const inventory = run(root, process.execPath, [program, "inventory", "--json"])
    expect(inventory.status, inventory.output).toBe(0)
    expect(inventory.output).toContain(`"source": ${JSON.stringify(workflowPath)}`)
  }, 180_000)

  it("writes byte-equal files the second time and accepts them with --check", () => {
    expect(apply()).toEqual(first)
    // The runner folds YAML lines. Check the actual command, including its version and temporary prefix.
    const workflow = first[workflowPath]
    if (workflow === undefined) throw new Error(`Missing generated workflow at ${workflowPath}`)
    // A generated workflow from an earlier release must not preserve its own mutable tag.
    writeFileSync(join(root, workflowPath), workflow.replace(nodeAction, "actions/setup-node@v4"))
    expect(apply()).toEqual(first)
    const steps = ciSteps(workflow)
    const node = steps.findIndex((step) => step.uses === nodeAction)
    expect(node).toBeGreaterThanOrEqual(0)
    expect(steps.slice(node, node + 4)).toEqual([
      { uses: nodeAction, with: { "node-version": 26 } },
      expect.objectContaining({
        name: "Keep the CLI on its own Node",
        run: expect.stringContaining(`@smthrs/cli@${releaseVersion} smithers-ci@${releaseVersion}`)
      }),
      {
        name: "Generated files are up to date",
        shell: "bash",
        run: "node \"$RUNNER_TEMP\"/smithers-cli/node_modules/.bin/smithers-ci apply --check"
      },
      { uses: "extractions/setup-just@v3" }
    ])
    const check = run(root, process.execPath, [program, "apply", "--check"])
    expect(check.status, check.output).toBe(0)
  }, 180_000)
})
