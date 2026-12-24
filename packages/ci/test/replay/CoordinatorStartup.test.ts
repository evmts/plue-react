import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { expect, it } from "vitest"
import { encodeFrame, parseCoordinatorEvent, workerTag } from "../../src/replay/CoordinatorProtocol.ts"
import { coordinatorArgv } from "../../src/replay/CoordinatorWorker.ts"
import { plannerEnvironment } from "./fixture.ts"

// Observe the real startup sequence instead of asserting an elapsed time on a shared runner.
it("starts a checkout coordinator without full CLI prefill and transforms the first declaration", () => {
  const root = mkdtempSync(join(tmpdir(), "coord-start-"))
  try {
    const cli = fileURLToPath(new URL("../../../smithers/bin/smithers.mjs", import.meta.url))
    const [node, ...args] = coordinatorArgv({
      node: process.execPath,
      cliEntry: cli,
      rawCliEntry: cli,
      withToken: false
    })
    const hook = join(root, "observe.mjs")
    const receipt = join(root, "observed.json")
    writeFileSync(
      hook,
      `
import { registerHooks } from "node:module"
import { writeFileSync } from "node:fs"
const pending = Symbol.for("smthrs/effect-resolution-typescript-bootstrap")
let deferred = false
registerHooks({ load(url, context, next) {
  if (url.endsWith("/src/BuildSession.ts")) deferred = typeof globalThis[pending] === "function"
  return next(url, context)
} })
process.on("exit", () => writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({
  deferred, promoted: globalThis[pending] === undefined, project: process.env.VIBELANG_PROJECT
})))
`
    )
    mkdirSync(join(root, ".smithers"))
    writeFileSync(
      join(root, ".smithers", "WORKSPACE.ts"),
      `import { Smithers as S } from "@smthrs/targets"
export const Workspace = S.Workspace("replay", {
  repository: "https://example.invalid/replay",
  cache: S.Cache({ directory: ".flows" }),
  host: S.Host({ bins: ["sh"] })
})
`
    )
    writeFileSync(
      join(root, "PACKAGE.ts"),
      `import { Smithers as S } from "@smthrs/targets"
enum Target { Check = "replayCheck" }
export const Package = S.Package({ targets: { [Target.Check]: S.Shell.Test({ shell: "true", sandbox: "none" }) } })
`
    )
    const tag = workerTag()
    const input = encodeFrame({ type: "hello", tag }) + encodeFrame({
      type: "run",
      id: "plan",
      args: ["ci", "//:replayCheck", "--plan", "--json"],
      cwd: root,
      env: { PATH: process.env.PATH ?? "", HOME: root },
      outputMode: "all"
    }) + encodeFrame({ type: "shutdown" })
    const child = spawnSync(node, ["--import", pathToFileURL(hook).href, ...args], {
      cwd: root,
      input,
      env: plannerEnvironment({ HOME: root, VIBELANG_CACHE_DIR: join(root, "cold"), VIBELANG_REGISTER_DEBUG: "1" }),
      encoding: "utf8",
      timeout: 90_000
    })
    expect(child.status, child.stdout + child.stderr).toBe(0)
    const events = child.stdout.trimEnd().split("\n").map((line) => parseCoordinatorEvent(line, tag))
    expect(events.at(-1), child.stdout.slice(-500)).toMatchObject({ type: "done", id: "plan", exitCode: 0 })
    const stdout = events.flatMap((event) => event?.type === "chunk" && event.stream === "stdout" ? [event.data] : [])
      .join("")
    expect(JSON.parse(stdout).roots).toContain("//:replayCheck")
    expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({ deferred: true, promoted: true })
    expect(child.stderr).not.toContain("vibelang/register: prefill:")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.each(["bundled", "legacy", "disabled"])("selects the correct session runtime for a %s installation", (mode) => {
  const root = mkdtempSync(join(tmpdir(), "coord-installed-"))
  try {
    const cli = join(root, "bin", "smithers.mjs")
    mkdirSync(join(root, "bin"))
    mkdirSync(join(root, "dist", "bundle-build"), { recursive: true })
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@smthrs/cli", type: "module" }))
    writeFileSync(cli, "throw new Error(\"unexpected one-shot startup\")")
    writeFileSync(join(root, "bin", "bundle-origin.mjs"), "export const resolveHooks = () => ({})")
    const bundle = join(root, "dist", "bundle-build", "bin.js")
    const session = `let count = 0
export const prepare = () => {}
export const execute = async ({ environment, stdout }) => {
  stdout.write(String(++count) + ":" + environment.REQUEST)
  return 0
}`
    if (mode === "bundled") {
      writeFileSync(bundle, session + "\nexport const openBuildSession = () => ({ execute })")
    } else {
      const build = join(root, "node_modules", "@smthrs", "build-cli")
      mkdirSync(build, { recursive: true })
      writeFileSync(join(build, "package.json"), JSON.stringify({ type: "module" }))
      writeFileSync(join(build, "effect-resolution.js"), "export const installEffectResolution = () => {}")
      mkdirSync(join(root, "dist", "esm"))
      writeFileSync(join(root, "dist", "esm", "BuildSession.js"), session)
      writeFileSync(bundle, mode === "legacy" ? "export const runBuild = () => {}" : "throw Error('disabled')")
    }
    const tag = workerTag()
    const [node, ...args] = coordinatorArgv({
      node: process.execPath,
      cliEntry: cli,
      rawCliEntry: cli,
      withToken: false
    })
    const input = encodeFrame({ type: "hello", tag }) +
      ["one", "two"].map((id) =>
        encodeFrame({
          type: "run",
          id,
          args: ["--version"],
          cwd: root,
          env: { REQUEST: id },
          outputMode: "all"
        })
      ).join("") + encodeFrame({ type: "shutdown" })
    const child = spawnSync(node, args, {
      cwd: root,
      input,
      env: plannerEnvironment({ HOME: root, SMITHERS_DISABLE_BUNDLE: mode === "disabled" ? "1" : "0" }),
      encoding: "utf8",
      timeout: 30_000
    })
    if (mode === "legacy") {
      expect(child.status).toBe(1)
      expect(child.stdout).toContain("installed build bundle does not support sessions")
      return
    }
    expect(child.status, child.stderr).toBe(0)
    const events = child.stdout.trimEnd().split("\n").map((line) => parseCoordinatorEvent(line, tag))
    expect(events.flatMap((event) => event?.type === "chunk" ? [event.data] : [])).toEqual(["1:one", "2:two"])
    expect(events.flatMap((event) => event?.type === "done" ? [event.exitCode] : [])).toEqual([0, 0])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
