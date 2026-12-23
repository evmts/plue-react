import * as Schema from "effect/Schema"
import { rmSync } from "node:fs"
import { afterAll, describe, expect, it } from "vitest"
import { parts } from "../../src/cli/parts.vibe"
import { exitCodes } from "../../src/contract/Command.vibe"
import { ReplayReport } from "../../src/contract/ReplayReport.vibe"
import { footer } from "../../src/native/index.vibe"
import { unavailable } from "../../src/select/Failure.vibe"
import { inProcess, modelLostFor } from "../cli/inProcess.vibe"
import { bin, changed, type Outcome, recorder, snapshot, spawn, temporary } from "../cli/repo.ts"
import { offlineMac } from "../replay/place.ts"
import { linkedPlannerEnv, makeOwnWith, ownFiles, smthrs } from "./own.ts"
import { commit, repository } from "./repo.ts"

const made: Array<string> = []
const keep = (path: string): string => {
  made.push(path)
  return path
}
afterAll(() => made.forEach((root) => rmSync(root, { recursive: true, force: true })))

const environment = { HOME: keep(temporary("home")), PATH: process.env["PATH"] }

const run = async (
  args: ReadonlyArray<string>,
  root: string,
  model?: Parameters<typeof inProcess>[7],
  env: NodeJS.ProcessEnv = environment
): Promise<Outcome> => {
  const sink = recorder()
  const code = await inProcess(args, root, parts, sink.service as never, env, undefined, undefined, model)
  return { code, stdout: sink.stdout(), stderr: sink.stderr() }
}

describe("smithers-ci on a repository that builds with Smithers build", { timeout: 300_000 }, () => {
  it.runIf(offlineMac())(
    "gives each native run a private supervisor socket without the host planner",
    async () => {
      // A local npm install with no link to this checkout. A run can only
      // produce a receipt after its supervisor has received a local message.
      const program = `#!/usr/bin/env node
const fs = require("node:fs")
const net = require("node:net")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const label = "//:a"
if (process.argv.includes("--plan")) {
  console.log(JSON.stringify({ verb: "ci", pattern: label, roots: [label],
    targets: [{ label, target: "Shell.Test", keyPreview: "socket", cacheable: false, dependencies: [] }] }))
} else {
  const root = tmpdir()
  if (!/^\\/private\\/tmp\\/smithers-ci-[A-Za-z0-9]{6}$/.test(root)) throw Error("not a private control directory")
  fs.writeFileSync(join(root, "started"), label, { flag: "wx" })
  const socket = join(fs.mkdtempSync(join(root, "sm-p-")), "s")
  const server = net.createServer(client => client.end("ready"))
  server.listen(socket, () => {
    const client = net.createConnection(socket)
    let response = ""
    client.setEncoding("utf8")
    client.on("data", chunk => { response += chunk })
    client.on("end", () => {
      if (response !== "ready") throw Error("missing supervisor response")
      const results = [{ label, status: "ran", key: "socket", durationMs: 1 }]
      fs.writeFileSync(process.argv[process.argv.indexOf("--results-file") + 1],
        JSON.stringify({ ok: true, counts: { ran: 1, hit: 0, skipped: 0, failed: 0 }, results }))
      server.close()
    })
  })
}
`
      const root = keep(repository({
        ...ownFiles(),
        "tools/install.mjs": `import { mkdirSync, writeFileSync } from "node:fs"
mkdirSync("node_modules/.bin", { recursive: true })
writeFileSync("node_modules/.bin/smthrs", ${JSON.stringify(program)}, { mode: 0o755 })
`
      }))
      const outcome = await run(["--commits", "1", "--json", "--no-trial", "--targets", "//:a"], root)
      expect(outcome.code, outcome.stderr).toBe(exitCodes.ok)
      const report = Schema.decodeUnknownSync(ReplayReport)(JSON.parse(outcome.stdout))
      for (const mode of ["baseline", "normal"] as const) {
        expect(report.commits[0]?.[mode].counts).toEqual({ ran: 1, hit: 0, skipped: 0, failed: 0 })
      }
    }
  )

  it.runIf(offlineMac(environment))("refuses a launcher linked to the host checkout by default", async () => {
    const root = keep(makeOwnWith(smthrs))
    const outcome = await run(["--commits", "1"], root)
    expect(outcome.code, outcome.stderr).toBe(exitCodes.unsupported)
    expect(outcome.stderr).toContain("smthrs ci --plan exited 126")
    expect(outcome.stderr).toContain("keep the launcher and its dependencies inside the replay checkout")
  })

  const linked = linkedPlannerEnv(environment)

  it("replays the repository's own targets by default and says nothing was converted", async () => {
    const root = keep(makeOwnWith(smthrs))
    const before = snapshot(root)
    const outcome = await run(["--commits", "1"], root, undefined, linked)
    expect(outcome.code, outcome.stderr).toBe(exitCodes.ok)
    expect(outcome.stdout.trimEnd().endsWith(`\n\n${footer("WORKSPACE.ts")}`)).toBe(true)
    expect(outcome.stdout).not.toContain("apply would write")
    expect(outcome.stdout.startsWith("own targets  //:a //:b //:c\n\n")).toBe(true)
    expect(outcome.stderr).toContain(
      "smithers-ci: replaying the repository's own targets (WORKSPACE.ts): //:a //:b //:c"
    )
    expect(changed(before, snapshot(root))).toEqual([])
  })

  it("replays the patterns --targets names and prints the report as JSON, as a process", async () => {
    const root = keep(makeOwnWith(smthrs))
    const outcome = await spawn(
      bin,
      ["replay", "--commits", "1", "--json", "--targets", "//:a,//:b"],
      root,
      linkedPlannerEnv(process.env)
    )
    expect(outcome.code, outcome.stderr).toBe(exitCodes.ok)
    const report = Schema.decodeUnknownSync(ReplayReport)(JSON.parse(outcome.stdout))
    expect(report.commits).toHaveLength(1)
    expect(report.targets).toEqual(["//:a", "//:b"])
    expect(report.commits[0]?.baseline.counts).toEqual({ hit: 0, ran: 2, failed: 0, skipped: 0 })
    expect(report.commits[0]?.normal.counts).toEqual({ hit: 0, ran: 2, failed: 0, skipped: 0 })
    expect(report.mismatches).toBe(0)
    // The CI's third pattern was not asked for, so its job is left out with the job that runs no target.
    expect(report.notReplayed?.map((entry) => entry.job)).toEqual(["ci.yml:targets", "ci.yml:docs"])
  })

  it("asks the model before it copies or runs anything, and exits 4 when it cannot answer", async () => {
    const root = keep(makeOwnWith(smthrs))
    const before = snapshot(root)
    const outcome = await run(["--mode", "both", "--commits", "1"], root)
    expect(outcome.code, outcome.stderr).toBe(exitCodes.failed)
    expect(outcome.stdout).toBe("")
    expect(outcome.stderr).toContain("Or run with --mode normal")
    expect(outcome.stderr).not.toContain("replaying the repository's own targets")
    expect(changed(before, snapshot(root))).toEqual([])
  })

  it("prints the whole normal-mode report and exits 4 when the model is lost midway", async () => {
    const root = keep(makeOwnWith(smthrs))
    commit(root, "a change the model cannot be asked about", { "b.sh": "# two\nexit 0\n", "notes.md": "two\n" })
    const lost = modelLostFor((items) => items.some((item) => item.changedFileExtensions.includes(".md")))
    const outcome = await run(["--mode", "both", "--commits", "2"], root, lost, linked)
    const why = unavailable({ _tag: "flows/model/ClassifierError", code: "unreachable" } as never)
    expect(outcome.code, outcome.stderr).toBe(exitCodes.failed)
    expect(outcome.stdout).toContain("2 commits · 0 mismatches")
    expect(outcome.stdout).toContain(`Fast mode was not measured. ${why}`)
    expect(outcome.stdout).not.toMatch(/^fast/m)
    expect(outcome.stderr.endsWith(`smithers-ci: fast mode was not measured. ${why}\n`)).toBe(true)
  }, 900_000)

  it("words the footer once", () => {
    expect(footer(".smithers/WORKSPACE.ts")).toBe(
      "This repository already builds with Smithers build (.smithers/WORKSPACE.ts). The replay ran its own targets, cold against cached; there is nothing for apply to convert. This run wrote nothing to the repository."
    )
  })
})
