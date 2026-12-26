import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { parse as parseYaml } from "yaml"
import type { Ci } from "../../src/contract/Inventory.vibe"
import { Inventory } from "../../src/contract/Inventory.vibe"
import { files } from "../../src/generate/index.vibe"
import { workflowPath } from "../../src/generate/Render.ts"

const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
const bin = fileURLToPath(new URL("../../bin/smithers-ci.mjs", import.meta.url))

const made: Array<string> = []
afterAll(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true })
})

describe("the executable in an install", () => {
  it("runs the built program, even inside a stranger's pnpm workspace", () => {
    const root = mkdtempSync(join(tmpdir(), "smithers-ci-install-"))
    made.push(root)
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n")
    const installed = join(root, "node_modules", "smithers-ci")
    const cli = join(installed, "dist", "esm", "cli")
    mkdirSync(join(installed, "bin"), { recursive: true })
    mkdirSync(cli, { recursive: true })
    cpSync(bin, join(installed, "bin", "smithers-ci.mjs"))
    writeFileSync(join(installed, "package.json"), "{\"type\":\"module\"}\n")
    writeFileSync(
      join(cli, "main.js"),
      "export const main = async (args) => { console.log('built', args[0]); return 7 }\n"
    )
    writeFileSync(join(cli, "Signals.js"), "export const listenTo = () => undefined\n")
    // The program asks this module for its environment before it runs anything.
    writeFileSync(join(cli, "Restart.js"), "export const own = async (program) => ({ ...program.env })\n")
    const result = spawnSync(process.execPath, [join(installed, "bin", "smithers-ci.mjs"), "inventory"], {
      cwd: root,
      encoding: "utf8"
    })
    expect(result.stderr).toBe("")
    expect(result.stdout).toBe("built inventory\n")
    expect(result.status).toBe(7)
  })
})

describe("the workflow apply writes", () => {
  const commands = () => {
    const document = JSON.parse(
      readFileSync(new URL("../fixtures/inventory.justfile-zig.json", import.meta.url), "utf8")
    )
    const generated = Effect.runSync(files(Schema.decodeUnknownSync(Inventory)(document) as Ci))
    const workflow = generated.find((file) => file.path === workflowPath)?.content
    const documentYaml = parseYaml(workflow!) as {
      jobs: { ci: { steps: ReadonlyArray<{ run?: string }> } }
    }
    return documentYaml.jobs.ci.steps.flatMap(({ run }) =>
      run?.includes("npm install --prefix") || run?.includes("/smithers-cli/node_modules/.bin/") ? [run] : []
    )
  }

  it("installs this release of smithers-ci and the @smthrs/cli it was released with", () => {
    const [setup, check, run] = commands()
    expect(manifest.dependencies["@smthrs/cli"]).toBe(manifest.version)
    expect(setup).toContain(`@smthrs/cli@${manifest.version} smithers-ci@${manifest.version}`)
    expect(setup).toContain("--ignore-scripts")
    expect(check).toContain("/.bin/smithers-ci apply --check")
    expect(run).toContain("/.bin/smthrs ci ")
  })

  it("runs both launchers in a pnpm-only checkout without asking npm to manage the checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "smithers-ci-pnpm-"))
    made.push(root)
    const cwd = join(root, "checkout")
    const runner = join(root, "runner temp")
    const tool = join(root, "tool")
    for (const directory of [cwd, runner, tool]) mkdirSync(directory)
    const project = {
      name: "fixture",
      packageManager: "pnpm@11.25.0",
      devEngines: { packageManager: { name: "pnpm", onFail: "error" } }
    }
    writeFileSync(join(cwd, "package.json"), JSON.stringify(project))
    // Substitute one local package for both released packages. npm still reads the generated flags.
    writeFileSync(
      join(tool, "package.json"),
      JSON.stringify({
        name: "fixture-tools",
        version: "1.0.0",
        bin: { "smithers-ci": "check.cjs", smthrs: "run.cjs" }
      })
    )
    for (const file of ["check.cjs", "run.cjs"]) {
      writeFileSync(
        join(tool, file),
        [
          "#!/usr/bin/env node",
          "const { packageManager } = require(process.cwd() + '/package.json')",
          "console.log(JSON.stringify({ packageManager, args: process.argv.slice(2) }))",
          ""
        ].join("\n"),
        { mode: 0o755 }
      )
    }
    const commandsToRun = commands()
    expect(commandsToRun).toHaveLength(3)
    const output = commandsToRun.flatMap((command, index) => {
      const script = command.replaceAll("${{ runner.temp }}", runner).replace(
        /@smthrs\/cli@\S+ smithers-ci@\S+/,
        "\"file:$TOOL\""
      )
      const result = spawnSync("bash", ["-ec", script], {
        cwd,
        encoding: "utf8",
        env: {
          HOME: root,
          PATH: process.env["PATH"],
          TOOL: tool,
          RUNNER_TEMP: runner,
          npm_config_offline: "true",
          npm_config_cache: join(root, "npm-cache")
        }
      })
      expect(result.status, result.stderr).toBe(0)
      return index === 0 ? [] : [JSON.parse(result.stdout)]
    })
    expect(output).toEqual([
      { packageManager: project.packageManager, args: ["apply", "--check"] },
      {
        packageManager: project.packageManager,
        args: expect.arrayContaining(["ci", "//...", "--cache-dir", join(runner, "smithers-ci")])
      }
    ])
  })
})
