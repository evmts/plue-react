import * as NodeServices from "@effect/platform-node/NodeServices"
import { TerminalRecording } from "@smthrs/testing"
import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bunCommand, drawn, key, Tui } from "./tmux.ts"
import { app, installTerminalHooks, openTerminal, repository, start } from "./tui-fixture.ts"

installTerminalHooks()

describe("startup", () => {
  for (const stream of ["stdin", "stdout"]) {
    it(`refuses redirected ${stream} while the other stream is a terminal`, async () => {
      const cwd = repository()
      const output = join(cwd, "redirected-output")
      const script = join(cwd, "launch.sh")
      writeFileSync(
        script,
        `${bunCommand} ${join(app, "src/main.tsx")} ${
          stream === "stdin" ? "< /dev/null" : `> ${output}`
        }\nstatus=$?\nprintf 'child-exit-%s\\n' "$status"\ncat\n`
      )
      const tui = await openTerminal({
        cwd,
        command: `sh ${script}`,
        env: { PATH: process.env.PATH ?? "", SMITHERS_TUI_REPLAY: join(app, "test/fixtures/pong.jsonl") }
      })
      const screen = await tui.until((screen) => screen.includes("child-exit-1"), 5_000, "terminal refusal")
      expect(screen).toContain("Interactive mode requires a terminal. Use --print <prompt>.")
      if (stream === "stdout") expect(readFileSync(output, "utf8")).toBe("")
    }, 15_000)
  }
})

describe("composer mode", () => {
  it("keeps typing immediately after clicking back to Chat", async () => {
    const { tui } = await start()
    await tui.press(key.ctrlS)
    await tui.until((screen) => screen.includes("No turns yet"), 5_000, "summary focus")
    const lines = tui.screen().split("\n")
    const row = lines.findIndex((line) => line.includes("Chat"))
    const at = `${lines[row]!.indexOf("Chat") + 1};${row + 1}`
    await tui.press(`\x1b[<0;${at}M\x1b[<0;${at}mkeep-click-draft`)
    await tui.until((screen) => /┃\s+keep-click-draft/.test(screen), 5_000, "mouse handoff keeps complete draft")
  }, 60_000)

  for (const close of [key.ctrlS, key.ctrlC, key.ctrlBracket, "i"]) {
    it(`keeps typing when leaving Summary focus in one burst (${JSON.stringify(close)})`, async () => {
      const { tui } = await start()
      await tui.press(key.ctrlS)
      await tui.until((screen) => screen.includes("No turns yet"), 5_000, "summary")
      // Summary opens with the composer focused; Tab gives its rows the keys (#3682).
      await tui.press(key.tab)
      await tui.until((screen) => screen.includes("esc Chat"), 5_000, "summary focus")
      await tui.press(close + "keep-all-characters")
      await tui.until((screen) => /┃\s+keep-all-characters/.test(screen), 5_000, "complete draft after focus change")
    }, 60_000)
  }

  it("keeps short-terminal input, queue controls, and status visible", async () => {
    const { tui } = await start({ cols: 40, rows: 12, holdMs: 60_000 })
    // `?` is the one key that opens the keys (e3e8cbc377), and closes them again.
    await tui.press("?")
    await tui.until((screen) => /Keys\s+esc/.test(screen), 5_000, "home help")
    await tui.press("?")
    await tui.until((screen) => !/Keys\s+esc/.test(screen), 5_000, "home help closed")
    await tui.press("\x1b[200~one\ntwo\nthree\nfour\nfive\nsix\x1b[201~")
    await tui.until((screen) => screen.includes("six") && drawn(screen), 5_000, "bounded multiline input")
    await tui.press(key.enter)
    await tui.type("queued one")
    await tui.press("\x1b\r")
    await tui.type("queued two")
    await tui.press("\x1b\r")
    await tui.until(
      (screen) => screen.includes("2 queued:") && screen.includes("alt+up") && drawn(screen),
      5_000,
      "compact queue"
    )
    await tui.press(key.escape)
    await tui.until(
      (screen) => screen.includes("queued two") && drawn(screen) && !screen.includes("2 queued:"),
      5_000,
      "interrupted queue in editor"
    )
  }, 60_000)

  it("names no mode by default and shows shell once the draft starts with !", async () => {
    const { tui } = await start()
    const footer = (screen: string) =>
      screen.split("\n").find((line) => line.includes("replay fix-add.jsonl"))?.replace(/^\s*┃/, "").trim()
    expect(footer(tui.screen())).toBe("replay fix-add.jsonl")
    await tui.type("!")
    const screen = await tui.until((screen) => footer(screen)?.includes("shell") === true, 5_000, "shell mode")
    expect(footer(screen)).toBe("shell  ·  replay fix-add.jsonl")
  }, 60_000)
})

describe("ctrl+c and ctrl+d", () => {
  it("clears the editor on the first press and exits on a second within 500ms", async () => {
    const { tui } = await start()
    await tui.type("draft that should go away")
    await tui.until((screen) => screen.includes("draft that should go away"))
    await tui.press(key.ctrlC)
    await tui.until((screen) => !screen.includes("draft that should go away"), 3_000, "cleared editor")
    // Outside the window: a single press only clears.
    await new Promise((resolve) => setTimeout(resolve, 700))
    await tui.press(key.ctrlC)
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(tui.alive).toBe(true)
    await tui.press(key.ctrlC + key.ctrlC)
    expect(await tui.waitForExit()).toEqual({ code: 0 })
  }, 60_000)

  it("exits on ctrl+d only when the editor is empty", async () => {
    const { tui } = await start()
    await tui.type("x")
    await tui.press(key.ctrlD)
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(tui.alive).toBe(true)
    await tui.press(key.backspace)
    await tui.press(key.ctrlD)
    expect(await tui.waitForExit()).toEqual({ code: 0 })
  }, 60_000)
})

describe("tabs", () => {
  // Summary opens with the composer focused (#3682): its footer's Ctrl+S goes back to Chat,
  // and Chat's opens Summary.
  const inSummary = (screen: string) => screen.includes("ctrl+s Chat")
  const inChat = (screen: string) => screen.includes("ctrl+s Summary")

  it("shows the back hint on Ctrl+S Summary and returns to Chat", async () => {
    const { tui } = await start()
    await tui.press(key.ctrlS)
    await tui.until(inSummary, 5_000, "summary back hint")
    await tui.press(key.ctrlS)
    await tui.until(inChat, 5_000, "chat after ctrl+s")
    await tui.press(key.ctrlS)
    await tui.until(inSummary, 5_000, "summary again")
    await tui.press(key.escape)
    await tui.until(inChat, 5_000, "chat after esc")
  }, 60_000)

  it("switches Chat and Summary by clicking a tab title", async () => {
    const { tui } = await start()
    await tui.click("Summary")
    await tui.until(inSummary, 5_000, "summary footer")
    await tui.click("Chat")
    await tui.until(inChat, 5_000, "chat footer")
  }, 60_000)

  it("cycles tabs with ctrl+] and ctrl+left", async () => {
    const { tui } = await start()
    await tui.press(key.ctrlBracket)
    await tui.until(inSummary, 5_000, "summary after ctrl+]")
    await tui.press(key.ctrlBracket)
    await tui.until(inChat, 5_000, "chat after ctrl+]")
    await tui.press(key.ctrlLeft)
    await tui.until(inSummary, 5_000, "summary after ctrl+left")
  }, 60_000)

  it("steps once per ctrl+] even when two arrive before the next render", async () => {
    const { tui } = await start()
    // One PTY write: the second ctrl+] is handled before the first one's tab has drawn.
    await tui.press(`${key.ctrlBracket}${key.ctrlBracket}`)
    await tui.press(key.ctrlBracket)
    await tui.until(inSummary, 5_000, "summary after three ctrl+]")
  }, 60_000)
})

describe("custom agents", () => {
  /** A scratch repository holding the example agent, `examples/custom-agent/.smithers/flows/review/flow.mdx`. */
  const withAgent = () => {
    const cwd = repository()
    cpSync(join(app, "examples", "custom-agent", ".smithers", "flows"), join(cwd, ".smithers", "flows"), {
      recursive: true
    })
    return cwd
  }

  it("/flow review x opens a review tab and the composer still takes input", async () => {
    const { tui } = await start({ cwd: withAgent(), holdMs: 2_000 })
    await tui.type("/flow review look at math.js")
    await tui.press(key.escape)
    await tui.press(key.enter)
    await tui.until((screen) => /[◐◓◑◒] review: look at math\.js ·/.test(screen), 20_000, "agent card")
    await tui.type("still here")
    await tui.until((screen) => /┃\s+still here/.test(screen), 5_000, "composer usable while the agent runs")
    await tui.until((screen) => /review: look at math\.js · \d+m?s/.test(screen), 5_000, "running card")
    expect(tui.screen()).not.toContain("review: look at math.js · running")
    await tui.press(key.ctrlBracket)
    await tui.press(key.ctrlBracket)
    await tui.until((screen) => screen.includes("x Stop"), 5_000, "agent tab")
    await tui.press("\x1bx")
    // The confirmation names the request; the tab adds the agent (as b6928c275c's unit cases read).
    await tui.until((screen) => /Stop look at math\.js\?/.test(screen), 5_000, "stop confirmation")
    await tui.press(key.enter)
    await tui.until(
      (screen) => screen.includes("■ stopped") && screen.includes("r Resume") && !screen.includes("x Stop"),
      20_000,
      "stopped from the real outcome"
    )
  }, 120_000)

  it("/flows lists an agent with its key; Enter starts it at once", async () => {
    const { tui } = await start({ cwd: withAgent() })
    await tui.type("/flows")
    await tui.press(key.escape)
    await tui.press(key.enter)
    await tui.until(
      // The example's key moved off alt+r, now Resume, in 573ce2ed81.
      (screen) => screen.includes("Flows") && /review\s+alt\+z\s+Reviews the uncommitted/.test(screen),
      20_000,
      "flows catalog"
    )
    await tui.press(key.enter)
    await tui.until((screen) => /review: Reviews the uncommitted/.test(screen), 20_000, "agent tab")
  }, 60_000)

  it("refuses an unknown agent with one line and keeps chat usable", async () => {
    const { tui } = await start({ cwd: withAgent() })
    // The first listing settles in the background; after it, the refusal is synchronous.
    await Bun.sleep(1_500)
    await tui.type("/flow nobody do it")
    await tui.press(key.escape)
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("No flow named nobody"), 10_000, "typed refusal")
  }, 60_000)
})

describe("terminal recording evidence", () => {
  it("records real TUI session commands and keyboard navigation as a replay and GIF", async () => {
    const root = mkdtempSync(join(tmpdir(), "tui-recording-"))
    const home = join(root, "home")
    const cwd = join(root, "project")
    mkdirSync(home)
    mkdirSync(cwd)
    const artifacts = process.env.SMITHERS_TERMINAL_ARTIFACTS ?? join(app, ".cache", "terminal-evidence")
    mkdirSync(artifacts, { recursive: true })
    const out = join(mkdtempSync(join(artifacts, "session-")), "recording")
    const recording = await Effect.runPromise(TerminalRecording.make({
      title: "TUI: session and keys",
      columns: 110,
      rows: 40,
      env: { PATH: process.env.PATH ?? "" }
    }))
    let tui: Tui | undefined
    const capture = (label: string) => Effect.runPromise(recording.capture(label, tui!.screen()))
    try {
      tui = await openTerminal({
        cwd,
        command: `${bunCommand} ${join(app, "src", "main.tsx")} ${cwd}`,
        env: {
          HOME: home,
          XDG_CONFIG_HOME: join(home, "config"),
          XDG_DATA_HOME: join(home, "data"),
          XDG_CACHE_HOME: join(home, "cache"),
          XDG_STATE_HOME: join(home, "state"),
          PATH: process.env.PATH ?? "",
          SMITHERS_AUTH_FILE: join(home, "auth.json"),
          SMITHERS_DISABLE_SYSTEM_KEYRING: "1",
          SMITHERS_TUI_SESSION_DIR: join(root, "sessions"),
          // No model turns: only real local commands are exercised.
          SMITHERS_TUI_REPLAY: join(app, "test", "fixtures", "pong.jsonl")
        }
      })
      await tui.until(drawn, 20_000, "fresh session")
      await capture("Fresh session")
      await tui.press("?")
      await tui.until(
        (screen) => screen.includes("Pick model") && screen.includes("Previous model"),
        5_000,
        "keyboard navigation"
      )
      await capture("Keyboard shortcuts")
      await tui.press("?")
      await tui.type("/new")
      await tui.press(key.enter)
      await tui.until((screen) => screen.includes("New conversation started"), 5_000, "new conversation")
      await capture("New conversation")
      await tui.type("/quit")
      await tui.press(key.enter)
      expect(await tui.waitForExit(5_000)).toEqual({ code: 0 })
      const evidence = await Effect.runPromise(recording.write(out).pipe(Effect.provide(NodeServices.layer)))
      const manifest = JSON.parse(readFileSync(evidence.manifest, "utf8"))
      expect(manifest.frames.map((frame: TerminalRecording.Frame) => frame.label)).toEqual([
        "Fresh session",
        "Keyboard shortcuts",
        "New conversation"
      ])
      expect(readFileSync(evidence.gif).subarray(0, 6).toString()).toBe("GIF89a")
      expect(existsSync(join(home, "auth.json"))).toBe(false)
      console.info(`Terminal evidence: ${evidence.manifest}`)
    } finally {
      await tui?.stop()
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)
})
