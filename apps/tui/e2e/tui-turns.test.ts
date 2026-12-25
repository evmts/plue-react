import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Session from "../src/session.ts"
import { bunCommand, drawn, key } from "./tmux.ts"
import {
  app,
  codingReplay,
  expectChangedThenUnchangedRead,
  fixture,
  idle,
  installTerminalHooks,
  openTerminal,
  readStatusSession,
  replayCells,
  repository,
  sessionFolder,
  start,
  successfulAnswer,
  unsavedSentence
} from "./tui-fixture.ts"

installTerminalHooks()

describe("esc", () => {
  it("interrupts a running agent turn and returns to idle", async () => {
    const { tui } = await start({ holdMs: 60_000 })
    await tui.type("node check.mjs fails. Fix it and show it passes.")
    await tui.press(key.enter)
    // The status line's working keys mark a running turn; its spinner and clock left in 559f9d8b27 (#3688).
    await tui.until((screen) => screen.includes("esc Interrupt"), 10_000, "running turn")
    await tui.press(key.escape)
    const screen = await tui.until((screen) => screen.includes("■ stopped") && idle(screen), 5_000, "stopped turn")
    expect(screen).toContain("Ask Smithers to change this repository")
  }, 60_000)

  it("cancels a running shell command", async () => {
    const { tui } = await start()
    await tui.type("!sleep 30")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Running… (esc to cancel)"), 5_000, "running shell")
    await tui.press(key.escape)
    await tui.until((screen) => screen.includes("(cancelled)"), 5_000, "cancelled shell")
  }, 60_000)

  it("Esc kills a SIGTERM-resistant shell and permits a new session", async () => {
    const { tui } = await start()
    await tui.type("!trap '' TERM; echo resistant-shell-ready; sleep 30")
    await tui.press(key.enter)
    await tui.until(
      (screen) => screen.includes("resistant-shell-ready") && screen.includes("Running… (esc to cancel)"),
      5_000,
      "resistant shell running"
    )
    // Wait for streamed output, rather than the command text, before signalling the group.
    await tui.until(
      (screen) => screen.split("resistant-shell-ready").length >= 3,
      5_000,
      "shell installed its signal handler"
    )
    await tui.press(key.escape)
    await tui.until((screen) => screen.includes("(cancelled)"), 5_000, "resistant shell cancelled")
    await tui.type("/new")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("New conversation started"), 5_000, "new session after cancellation")
  }, 30_000)

  it("quit waits for a resistant shell's process group to stop", async () => {
    const { tui, cwd } = await start()
    let pid: number | undefined
    try {
      await tui.type("!trap '' TERM; echo $$ > shell.pid; sleep 30")
      await tui.press(key.enter)
      await tui.until(() => existsSync(join(cwd, "shell.pid")), 5_000, "shell pid")
      pid = Number(readFileSync(join(cwd, "shell.pid"), "utf8").trim())
      await tui.type("/quit")
      await tui.press(key.enter)
      expect(await tui.waitForExit(5_000)).toEqual({ code: 0 })
      expect(() => process.kill(-pid!, 0)).toThrow()
    } finally {
      if (pid !== undefined) {
        try {
          process.kill(-pid, "SIGKILL")
        } catch {}
      }
    }
  }, 15_000)

  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    it(`${signal} stops an active shell process group`, async () => {
      const { tui, cwd } = await start()
      let pid: number | undefined
      try {
        await tui.type("!trap '' TERM; echo $$ $PPID > shell.pid; sleep 30")
        await tui.press(key.enter)
        await tui.until(() => existsSync(join(cwd, "shell.pid")), 5_000, "shell parent pid")
        const ids = readFileSync(join(cwd, "shell.pid"), "utf8").trim().split(/\s+/).map(Number)
        pid = ids[0]!
        process.kill(ids[1]!, signal)
        await tui.waitForExit(5_000)
        expect(() => process.kill(-pid!, 0)).toThrow()
      } finally {
        if (pid !== undefined) {
          try {
            process.kill(-pid, "SIGKILL")
          } catch {}
        }
      }
    }, 15_000)
  }

  it("shows a missing external editor failure and preserves the draft", async () => {
    const { tui } = await start({ editor: "/missing-tui-audit-editor" })
    await tui.type("keep my draft")
    await tui.press("\x07")
    const screen = await tui.until(
      (screen) => screen.includes("Editor unavailable") && drawn(screen),
      5_000,
      "editor startup failure"
    )
    expect(screen).toContain("keep my draft")
  }, 15_000)

  it("opens an external editor without running interactive shell startup hooks", async () => {
    const cwd = repository()
    const init = join(cwd, "shell-init")
    writeFileSync(init, "exit 37\n")
    const { tui } = await start({ cwd, shellInit: init, editor: "printf edited-without-startup >" })
    await tui.type("keep draft")
    await tui.press("\x07")
    await tui.until((screen) => screen.includes("edited-without-startup") && drawn(screen), 5_000, "editor completion")
  }, 15_000)

  it.skipIf(Bun.which("vim") === null)(
    "hands the real terminal to Vim and restores its edited Unicode draft",
    async () => {
      const { tui } = await start({ editor: "vim -u NONE -U NONE -i NONE -n" })
      await tui.type("original draft")
      await tui.press("\x07")
      await tui.until((screen) => screen.includes("prompt.md") && !drawn(screen), 5_000, "Vim foreground")
      await tui.press(key.ctrlC)
      await tui.press("gg0Cedited 中文 🦉")
      await tui.press(key.escape)
      await tui.press(":wq" + key.enter)
      const screen = await tui.until(
        (screen) => drawn(screen) && screen.includes("edited 中文 🦉"),
        5_000,
        "edited draft restored"
      )
      expect(screen).not.toContain("original draft")
      await tui.press("\x07")
      await tui.until((screen) => screen.includes("prompt.md") && !drawn(screen), 5_000, "Vim reopened")
      await tui.press(":cq" + key.enter)
      await tui.until((screen) => drawn(screen) && screen.includes("edited 中文 🦉"), 5_000, "cancel preserves draft")
    },
    30_000
  )

  it.skipIf(Bun.which("vim") === null)("cleans up a suspended external editor before restoring the draft", async () => {
    const cwd = repository()
    writeFileSync(join(cwd, "edit-vim.sh"), "echo $$ > vim.pid\nexec vim -u NONE -U NONE -i NONE -n \"$1\"\n")
    const { tui } = await start({ cwd, editor: "sh ./edit-vim.sh" })
    await tui.type("keep draft")
    await tui.press("\x07")
    await tui.until((screen) => screen.includes("prompt.md") && !drawn(screen), 5_000, "Vim foreground")
    const pid = Number(readFileSync(join(cwd, "vim.pid"), "utf8"))
    try {
      await tui.press("\x1a")
      await tui.until((screen) => drawn(screen) && screen.includes("keep draft"), 5_000, "suspended editor released")
      await Bun.sleep(100)
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      try {
        process.kill(pid, "SIGKILL")
      } catch {}
    }
  }, 30_000)

  it.skipIf(Bun.which("vim") === null)(
    "adopts terminal resizing while an external editor owns the foreground",
    async () => {
      const { tui } = await start({ cols: 80, rows: 20, editor: "vim -u NONE -U NONE -i NONE -n" })
      // A long private temporary path can wrap the basename across terminal rows.
      const vimReady = (screen: string) => screen.replace(/\s/g, "").includes("prompt.md") && !drawn(screen)
      await tui.press("\x07")
      await tui.until(vimReady, 5_000, "Vim foreground")
      await tui.resize(110, 40)
      await tui.press(":q!" + key.enter)
      await tui.until(
        (screen) => drawn(screen.split("\n")[39] ?? ""),
        5_000,
        "footer at resized bottom"
      )
      await tui.press("\x07")
      await tui.until(vimReady, 5_000, "Vim reopened")
      await tui.resize(60, 12)
      await tui.press(":q!" + key.enter)
      await tui.until(
        (screen) => drawn(screen.split("\n")[11] ?? ""),
        5_000,
        "footer after shrinking"
      )
    },
    30_000
  )

  it("termination while an external editor is open stops its child processes", async () => {
    const { tui, cwd } = await start({
      editor: "trap '' TERM HUP; echo $$ $PPID > editor.pid; sleep 30 & echo $! > editor-child.pid; wait; :"
    })
    let ids: Array<number> = []
    try {
      const main = { pid: tui.pid }
      await tui.press("\x07")
      await tui.until(() => existsSync(join(cwd, "editor-child.pid")), 5_000, "editor child")
      const [editor] = readFileSync(join(cwd, "editor.pid"), "utf8").trim().split(/\s+/).map(Number)
      const child = Number(readFileSync(join(cwd, "editor-child.pid"), "utf8").trim())
      ids = [editor!, child]
      process.kill(main.pid, "SIGTERM")
      await tui.waitForExit(5_000)
      for (const id of ids) expect(() => process.kill(id, 0)).toThrow()
    } finally {
      for (const id of ids) {
        try {
          process.kill(id, "SIGKILL")
        } catch {}
      }
    }
  }, 15_000)

  it("puts steered messages back in the editor when it stops the turn", async () => {
    const { tui } = await start({ holdMs: 60_000 })
    await tui.type("first prompt")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("alt+enter to queue"), 10_000, "running turn")
    await tui.type("also check the tests")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("steering"), 5_000, "steer")
    await tui.press(key.escape)
    await tui.until((screen) => screen.includes("Restored 1 queued message") && idle(screen), 5_000, "restored")
    expect(tui.screen()).toMatch(/┃\s+also check the tests/)
  }, 60_000)
})

describe("! shell commands", () => {
  it("runs !cmd in the working directory and records it for the agent", async () => {
    const { tui, cwd, sessions } = await start()
    await tui.type("!ls && echo done-$((1+1))")
    await tui.press(key.enter)
    const screen = await tui.until((screen) => screen.includes("done-2"), 10_000, "shell output")
    expect(screen).toContain("$ ls && echo done-$((1+1))")
    expect(screen).toContain("check.mjs")
    const folder = sessionFolder(sessions)
    const [file] = readdirSync(folder)
    const records = readFileSync(join(folder, file!), "utf8").trim().split("\n").map((line) => JSON.parse(line))
    expect(records.at(-1)).toMatchObject({
      type: "shell",
      excluded: false,
      result: { command: "ls && echo done-$((1+1))", exitCode: 0 }
    })
    expect(cwd).toBeTruthy()
  }, 60_000)

  it("shows a nonzero exit and keeps !! out of context", async () => {
    const { tui } = await start()
    await tui.type("!!node check.mjs")
    await tui.press(key.enter)
    const screen = await tui.until((screen) => screen.includes("(exit 1)"), 10_000, "exit status")
    expect(screen).toContain("add is wrong")
  }, 60_000)

  it("reads a shell write on the next replay turn (#1948)", async () => {
    const session = await readStatusSession()
    const { started, file } = session
    await started.tui.type("!printf stop-monitor > check-status.txt")
    await started.tui.press(key.enter)
    await started.tui.until(
      () =>
        Session.load(file).some((record) =>
          record.type === "shell" && record.result.command === "printf stop-monitor > check-status.txt" &&
          record.result.exitCode === 0
        ),
      10_000,
      "persisted shell write"
    )
    expect(readFileSync(join(started.cwd, "check-status.txt"), "utf8")).toBe("stop-monitor")
    await expectChangedThenUnchangedRead(session)
  }, 120_000)
})

describe("turns", () => {
  it("reads an external edit made between replay turns (#1948)", async () => {
    const session = await readStatusSession()
    // Simulate an editor or another worker changing the shared tree while chat is idle.
    writeFileSync(join(session.started.cwd, "check-status.txt"), "stop-monitor")
    await expectChangedThenUnchangedRead(session)
  }, 120_000)

  it("finishes coding with session storage inside the project", async () => {
    const cwd = repository()
    const replay = replayCells([
      "const before = await ctx.call(\"read\", { path: \"math.js\" }); console.log(before.content)",
      "await ctx.call(\"edit\", { path: \"math.js\", oldString: \"a - b\", newString: \"a + b\" }); const checked = await ctx.call(\"bash\", { mode: \"hermetic\", command: \"node check.mjs\", reads: [\".\"], writes: [], cwd: \".\" }); if (checked.exitCode !== 0) throw new Error(\"Check failed\"); console.log(checked.stdout)",
      "ctx.done(\"Fixed math.js; check passed\")"
    ])
    const started = await start({ cwd, replay, sessions: join(cwd, "sessions") })
    const { tui, sessions } = started
    await tui.type("node check.mjs fails. Fix it and show it passes.")
    await tui.press(key.enter)
    await successfulAnswer(started, "Fixed", 20_000)
    const folder = sessionFolder(sessions)
    const file = readdirSync(folder).find((name) => name.endsWith(".jsonl"))!
    const records = Session.load(join(folder, file))
    const outcome = records.findLast((record) => record.type === "outcome")
    expect(outcome?.type === "outcome" && outcome.outcome.answer).not.toContain("frame budget")
    expect(records.filter((record) => record.type === "event" && record.event._tag === "model-requested").length)
      .toBeLessThan(10)
    const mutations = records.flatMap((record) =>
      record.type === "event" && record.event._tag === "mutation-observed" ? [record.event.mutated] : []
    )
    expect(mutations).toEqual([false, true, false])
    expect(readFileSync(join(cwd, "math.js"), "utf8")).toContain("a + b")
    expect(spawnSync("node", ["check.mjs"], { cwd }).status).toBe(0)
  }, 30_000)

  it.each([40, 110])(
    "replays a whole coding turn at %i columns: cells stream, flows run, the answer lands",
    async (cols) => {
      const started = await start({ cols, cwd: repository({ git: true }), replay: codingReplay() })
      const { tui, cwd } = started
      await tui.type("node check.mjs fails. Fix it and show it passes.")
      await tui.press(key.enter)
      // A finished cell shows as its calls; its code waits for ctrl+o (7ae2587fce, #3038).
      await tui.until((screen) => screen.includes("listed ."), 20_000, "first cell")
      await successfulAnswer(started)
      expect(readFileSync(join(cwd, "math.js"), "utf8")).toContain("a + b")
      // The timeline is one row over the view, opened at the live end by Ctrl+T (f236b603b7, #3041).
      await tui.press("\x14")
      const recorded = await tui.until(
        (screen) => /◂Done\s+(\d+)\/\1 ▸esc Back/.test(screen),
        5_000,
        "recorded timeline"
      )
      const total = /◂Done\s+\d+\/(\d+) ▸/.exec(recorded)![1]!
      await tui.press("\x1b[H")
      await tui.until((screen) => new RegExp(`\\s0/${total} ▸`).test(screen), 5_000, "first journal position")
      await tui.press("\x1b[F")
      await tui.until((screen) => new RegExp(`◂Done\\s+${total}/${total} ▸`).test(screen), 5_000, "last position")
      await tui.press("\x13")
      // 40 columns clip the footer hints; Escape clearing these rows proves the panel had focus.
      await tui.until((screen) => /›\s+\d+ /.test(screen), 5_000, "summary keyboard focus")
      // Opening Summary interrupts the inspection: the first Esc ends it and keeps the opened tab (61ebde9f17, #3037).
      await tui.press(key.escape)
      expect(tui.screen()).toMatch(/›\s+\d+ /)
      await tui.press(key.escape)
      // Typing right behind Escape reads as alt+key, so wait for the chat to follow live again.
      await tui.until(
        (screen) => !/›\s+\d+ /.test(screen) && !screen.includes("esc Back") && idle(screen),
        5_000,
        "summary handles Escape and the chat follows live"
      )
      await tui.type("keep the composer usable")
      const inspected = await tui.until(
        (screen) => /┃\s+keep the composer usable/.test(screen),
        5_000,
        "chat after inspection"
      )
      if (process.env.STRIP_EVIDENCE_DIR) {
        writeFileSync(join(process.env.STRIP_EVIDENCE_DIR, `terminal-${cols}.txt`), inspected)
        writeFileSync(join(process.env.STRIP_EVIDENCE_DIR, `terminal-${cols}.html`), await tui.html())
      }
    },
    180_000
  )

  it("hides a finished cell's code and what it printed until ctrl+o", async () => {
    const replay = replayCells([
      `const lines = [\n${
        Array.from({ length: 40 }, (_, index) => JSON.stringify(`line ${index}`)).join(",\n")
      }\n];\nconsole.log(lines.map(line => ["output", "to", "a", "specific", "file", line].join(" ")).join("\\n"))`,
      "ctx.done(\"Printed the requested lines.\")"
    ])
    const started = await start({ replay })
    const { tui } = started
    await tui.type("Print the example lines.")
    await tui.press(key.enter)
    await successfulAnswer(started, "Printed")
    // Markdown lays the answer out after its first frame; a program under a second shows no time (b3043817c8).
    const folded = await tui.until(
      (screen) => /Printed the requested lines\.\s*\n\s+ctrl\+o program(?: · \d+m?s)?\s*\n/.test(screen),
      5_000,
      "folded answer"
    )
    expect(folded).not.toContain("const lines")
    expect(folded).not.toMatch(/printed \d+ lines?/)
    expect(folded).not.toContain("output to a specific file")
    await tui.press(key.ctrlO)
    await tui.until((screen) => screen.includes("output to a specific file"), 5_000, "expanded output")
    expect(tui.screen()).not.toMatch(/… \d+ more lines/)
  }, 180_000)

  it("settles a turn and keeps working when the session file stops accepting writes", async () => {
    const { tui, sessions, cwd } = await start({
      holdMs: 1_000,
      cwd: repository({ git: true }),
      replay: codingReplay()
    })
    await tui.type("node check.mjs fails. Fix it and show it passes.")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("esc Interrupt"), 10_000, "running turn")
    const folder = sessionFolder(sessions)
    chmodSync(join(folder, readdirSync(folder).find((name) => name.endsWith(".jsonl"))!), 0o444)
    await tui.until((screen) => screen.includes(unsavedSentence), 10_000, "unsaved record")
    // The screen says our sentence; the refused write's own error goes to the log.
    expect(readFileSync(join(sessions, "tui.log"), "utf8")).toContain("EACCES")
    // This case deliberately refuses every later journal write, so require the
    // real completed UI state and changed file instead of a persisted outcome.
    // A finished turn shows its answer; the `● Done` row left with the compact chrome (f236b603b7, #3041).
    await tui.until(
      (screen) => idle(screen) && screen.includes("Fixed math.js; node check.mjs prints ok."),
      90_000,
      "completed unsaved turn"
    )
    expect(readFileSync(join(cwd, "math.js"), "utf8")).toContain("a + b")
    expect(spawnSync("node", ["check.mjs"], { cwd }).status).toBe(0)
    await tui.type("second prompt after the failed write")
    await tui.press(key.enter)
    await tui.until(
      (screen) => screen.includes("esc Interrupt") && screen.includes("second prompt after the failed write"),
      10_000,
      "second turn"
    )
    await tui.press(key.escape)
    await tui.until((screen) => screen.includes("■ stopped") && idle(screen), 10_000, "second turn stopped")
  }, 120_000)

  it("recalls the previous prompt with up", async () => {
    const { tui } = await start()
    await tui.type("!echo first")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("$ echo first"))
    await tui.press(key.up)
    await tui.until((screen) => /┃\s+!echo first/.test(screen), 3_000, "recalled prompt")
  }, 60_000)

  it("continues a torn session tail and can reopen the newly saved turn", async () => {
    const first = await start({ replay: join(app, "test/fixtures/pong.jsonl") })
    await first.tui.type("before torn tail")
    await first.tui.press(key.enter)
    await successfulAnswer(first, "pong", 10_000)
    await first.tui.stop()
    process.env.SMITHERS_TUI_SESSION_DIR = first.sessions
    const file = Session.latest(first.cwd)!
    appendFileSync(file, "{\"type\":\"user\",\"at\":2,\"te")
    const second = await start({
      cwd: first.cwd,
      sessions: first.sessions,
      args: "-c",
      replay: join(app, "test/fixtures/pong.jsonl")
    })
    await second.tui.until((screen) => screen.includes("before torn tail"), 5_000, "torn tail ignored")
    const beforeResumedPrompt = Session.load(file).length
    await second.tui.type("after torn tail")
    await second.tui.press(key.enter)
    await successfulAnswer(second, "pong", 10_000, beforeResumedPrompt)
    await second.tui.stop()
    expect(Session.load(file).filter((record) => record.type === "user").map((record) => record.text))
      .toEqual(["before torn tail", "after torn tail"])
    const third = await start({
      cwd: first.cwd,
      sessions: first.sessions,
      args: "-c",
      replay: join(app, "test/fixtures/pong.jsonl")
    })
    await third.tui.until(
      (screen) => screen.includes("before torn tail") && screen.includes("after torn tail"),
      5_000,
      "both turns survive another restart"
    )
    expect(third.tui.screen()).not.toContain("damaged")
  }, 45_000)

  it("saves and resumes a conversation from a deeply nested project", async () => {
    const cwd = join(repository(), "a".repeat(90), "b".repeat(90), "c".repeat(90))
    mkdirSync(cwd, { recursive: true })
    const first = await start({ cwd, replay: join(app, "test/fixtures/pong.jsonl") })
    await first.tui.type("remember this deep project")
    await first.tui.press(key.enter)
    await successfulAnswer(first, "pong", 15_000)
    expect(first.tui.screen()).not.toContain(unsavedSentence)
    process.env.SMITHERS_TUI_SESSION_DIR = first.sessions
    const file = Session.latest(cwd)!
    expect(Session.load(file)).toContainEqual({
      type: "user",
      at: expect.any(Number),
      text: "remember this deep project"
    })
    await first.tui.stop()
    const resumed = await start({
      cwd,
      sessions: first.sessions,
      replay: join(app, "test/fixtures/pong.jsonl"),
      args: "-c"
    })
    await resumed.tui.until(
      (screen) => screen.includes("remember this deep project") && screen.includes("pong"),
      10_000,
      "deep project resumed"
    )
  }, 60_000)

  it("continues the latest session with -c", async () => {
    const first = await start()
    await first.tui.type("!echo remembered-output")
    await first.tui.press(key.enter)
    await first.tui.until((screen) => screen.includes("remembered-output"))
    await first.tui.stop()
    const tui = await openTerminal({
      cwd: first.cwd,
      command: `${bunCommand} ${join(app, "src", "main.tsx")} ${first.cwd} -c`,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        SMITHERS_TUI_REPLAY: fixture,
        SMITHERS_TUI_SESSION_DIR: first.sessions,
        SMITHERS_TUI_APPROVE: "all"
      }
    })
    await tui.until((screen) => screen.includes("remembered-output"), 20_000, "restored transcript")
  }, 90_000)
})
