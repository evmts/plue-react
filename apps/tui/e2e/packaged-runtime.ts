/** Exercise the shipped Node bundle and compiled executable (#1987, #1991, #2006). */
import { expect } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { drawn, key, Tui } from "./tmux.ts"

const app = resolve(import.meta.dir, "..")
const cli = resolve(app, "../../packages/smithers")

/** Relocate and drive a shipped bundle built by this worker's native packaging fixture. */
export const exercisePackagedRuntime = async (runtime: "node" | "compiled", buildMs: number): Promise<void> => {
  const started = Date.now()
  // Keep stage timings cumulative, including the shared build for this runtime.
  const timings: Record<string, number> = { built: buildMs }
  const mark = (stage: string) => {
    timings[stage] = buildMs + (Date.now() - started)
  }
  const root = mkdtempSync(join(tmpdir(), `tui-${runtime}-`))
  const installation = join(root, "installation")
  const installedCli = join(installation, "node_modules/@smthrs/cli")
  mkdirSync(installation)
  if (runtime === "node") {
    // Relocate the actual CLI package, including its external native export;
    // dependency links cannot supply the CLI's own published artifact.
    const modules = join(installation, "node_modules")
    mkdirSync(modules)
    for (const name of readdirSync(join(cli, "node_modules"))) {
      if (name.startsWith(".")) continue
      if (name.startsWith("@")) {
        mkdirSync(join(modules, name))
        for (const child of readdirSync(join(cli, "node_modules", name))) {
          if (name === "@smthrs" && (child === "platform-node" || child === "cli")) continue
          symlinkSync(realpathSync(join(cli, "node_modules", name, child)), join(modules, name, child))
        }
      } else symlinkSync(realpathSync(join(cli, "node_modules", name)), join(modules, name))
    }
    mkdirSync(installedCli, { recursive: true })
    cpSync(join(cli, "package.json"), join(installedCli, "package.json"))
    cpSync(join(cli, "vendor"), join(installedCli, "vendor"), { recursive: true })
    cpSync(join(cli, "dist/tui"), join(installedCli, "dist/tui"), { recursive: true })
    // The bundle loads the pinned private Effect adapters from `dist/vendor`.
    cpSync(join(cli, "dist/vendor"), join(installedCli, "dist/vendor"), { recursive: true })
    // The platform package has only its published helper, with no checkout
    // target directory available to repair a missing release file.
    const native = join(modules, "@smthrs/platform-node")
    const bin = join(native, "bin", `${process.platform}-${process.arch}`)
    mkdirSync(bin, { recursive: true })
    writeFileSync(
      join(native, "package.json"),
      JSON.stringify({ name: "@smthrs/platform-node", exports: { "./package.json": "./package.json" } })
    )
    cpSync(
      process.env.SMITHERS_WORKSPACE_JJ_EXPORT_BINARY ?? resolve(cli, "../../target/release/smithers-jj-export"),
      join(bin, "smithers-jj-export")
    )
  } else {
    cpSync(
      join(cli, `out/tui-binaries/tui-${process.platform}-${process.arch}/bin/smithers-tui`),
      join(installation, "smithers-tui")
    )
  }
  const executable = runtime === "node" ? join(installedCli, "dist/tui/main.js") : join(installation, "smithers-tui")
  expect(statSync(executable).isFile()).toBe(true)
  const project = join(root, "project")
  cpSync(join(app, "test/fixtures/flows-project"), project, {
    recursive: true,
    filter: (path) => !path.includes(".flows") && !path.includes("node_modules")
  })
  symlinkSync(join(app, "node_modules"), join(project, "node_modules"), "dir")
  const interactiveEditor = Bun.which("vim") !== null
  const editor = interactiveEditor ? "vim -u NONE -U NONE -i NONE -n" : `printf ${runtime}-editor-prompt >`
  const terminalOutput = join(root, "terminal.log")
  const command = runtime === "node"
    ? `env -u SMITHERS_WORKSPACE_JJ_EXPORT_BINARY node --experimental-ffi --disable-warning=ExperimentalWarning ${executable} ${project}`
    : `env -u SMITHERS_WORKSPACE_JJ_EXPORT_BINARY ${executable} ${project}`
  let tui: Tui | undefined
  try {
    tui = await Tui.start({
      cwd: project,
      command,
      captureOutput: terminalOutput,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        SMITHERS_TUI_REPLAY: join(app, "test/fixtures/pong.jsonl"),
        SMITHERS_TUI_SESSION_DIR: join(root, "sessions"),
        VISUAL: editor,
        EDITOR: editor
      }
    })
    await tui.until(drawn, 20_000, `${runtime} first draw`)
    mark("drawn")
    await tui.press("\x07")
    if (interactiveEditor) {
      await tui.until(
        (screen) => screen.includes("prompt.md") && !drawn(screen),
        5_000,
        `${runtime} Vim foreground`
      )
      await tui.resize(80, 20)
      await tui.press(key.ctrlC)
      await tui.press(`i${runtime}-editor-prompt`)
      await tui.press(key.escape)
      await tui.press(":wq" + key.enter)
    }
    await tui.until(
      (screen) => screen.includes(`${runtime}-editor-prompt`),
      10_000,
      `external editor under ${runtime}`
    )
    if (interactiveEditor) {
      await tui.until((screen) => drawn(screen.split("\n")[19] ?? ""), 5_000, `${runtime} editor resize`)
      await tui.resize(110, 40)
    }
    mark("editor")
    await tui.press(key.enter)
    await tui.until(
      // The answer on its own row; the composer's model line also names pong.jsonl.
      (screen) => /^\s+pong\s*$/m.test(screen) && drawn(screen) && !screen.includes("esc Interrupt"),
      30_000,
      `${runtime} chat`
    )
    mark("chat")
    await tui.type(`/flow echo text="${runtime} dynamic flow result"`)
    await tui.press(key.enter)
    mark("leaf-requested")
    // A closed child pipe must leave Node's terminal and flow controls usable.
    if (runtime === "node") process.kill(tui.pid, "SIGPIPE")
    await tui.until((screen) => screen.includes("✓ echo"), 30_000, "dynamic flow completed")
    mark("leaf-completed")
    // A flow ends in a chat card (d6300e6f9b): a click focuses it, enter opens its run.
    await tui.click("✓ echo")
    await tui.press(key.enter)
    const result = await tui.until(
      (screen) => screen.includes(`${runtime} dynamic flow result`),
      5_000,
      "persisted flow result"
    )
    mark("leaf-details")
    expect(result).not.toContain("does not drive")
    expect(result).not.toContain("r Resume")
    expect(result).not.toContain("x Stop")
    await tui.press("rx")
    expect(tui.screen()).not.toContain("Only a failed")
    await tui.click("Chat")
    await tui.type("/flow composed")
    await tui.press(key.enter)
    await tui.until((screen) => /[✓✗] composed/.test(screen), 30_000, "composed flow settled")
    await tui.click("composed ·")
    await tui.press(key.enter)
    const composed = await tui.until((screen) => /▸ [✓✗] composed/.test(screen), 5_000, "composed flow run")
    mark("composed")
    expect(composed).toContain("composed action callback output")
    expect(composed).toContain("▸ ✓ composed")
    expect(composed).not.toContain("does not drive")
    expect(composed).not.toContain("✗ composed")
  } catch (error) {
    mark("failed")
    const log = join(root, "sessions/tui.log")
    const artifact = join(app, "test-results", `packaged-${runtime}`)
    rmSync(artifact, { recursive: true, force: true })
    mkdirSync(artifact, { recursive: true })
    writeFileSync(join(artifact, "timings.json"), JSON.stringify(timings))
    for (const relative of ["project/.flows", "sessions", "terminal.log"]) {
      const source = join(root, relative)
      if (existsSync(source)) cpSync(source, join(artifact, relative), { recursive: true })
    }
    const processState = tui === undefined ? "No terminal process" : spawnSync(
      "ps",
      ["-p", String(tui.pid), "-o", "pid=,stat=,%cpu=,etime=,wchan="],
      { encoding: "utf8" }
    ).stdout
    const output = existsSync(terminalOutput) ? stripVTControlCharacters(readFileSync(terminalOutput, "utf8")) : ""
    const causes = [...output.matchAll(/(?:Error|Assertion|fatal|signal)[^\r\n]{0,1000}/gi)]
      .slice(-8).map((match) => match[0]).join("\n")
    throw new Error(
      [
        String(error),
        processState,
        `failure artifacts: ${artifact}`,
        existsSync(log) ? readFileSync(log, "utf8") : "No diagnostic log",
        causes,
        "terminal output:",
        output.slice(-4000)
      ].join("\n"),
      {
        cause: error
      }
    )
  } finally {
    await tui?.stop()
    mark("stopped")
    console.info(`${runtime} stages: ${JSON.stringify(timings)}`)
    rmSync(root, { recursive: true, force: true })
  }
}
