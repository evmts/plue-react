import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bunCommand, drawn, key, workerTab } from "./tmux.ts"
import {
  app,
  codingReplay,
  fixture,
  idle,
  installTerminalHooks,
  openTerminal,
  replayCells,
  repository,
  sessionFolder,
  start,
  successfulAnswer
} from "./tui-fixture.ts"

installTerminalHooks()

describe("runtime views", () => {
  it(
    "navigates summary rows with hjkl/arrows, expands code, toggles the real diff, and returns focus to chat",
    async () => {
      const started = await start({ cwd: repository({ git: true }), replay: codingReplay() })
      const { tui } = started
      await tui.type("node check.mjs fails. Fix it and show it passes.")
      await tui.press(key.enter)
      await successfulAnswer(started)
      await tui.type("/summary")
      await tui.press(key.enter)
      await tui.until((screen) => screen.includes("Asked:"), 5_000, "summary")
      // Summary opens with the composer focused; Tab gives its rows the keys (#3682).
      await tui.press(key.tab)
      await tui.until((screen) => screen.includes("enter Expand row"), 5_000, "summary rows")
      await tui.type("jl")
      await tui.until(
        (screen) => screen.includes("ctx.call(\"ls\"") && /› .*Ran node check\.mjs \(exit 1\)/.test(screen),
        5_000,
        "expanded first cell"
      )
      await tui.type("hj")
      await tui.until((screen) => /› .*Read math\.js/.test(screen), 5_000, "read row")
      await tui.type("j")
      await tui.until((screen) => /› .*Updated math\.js/.test(screen), 5_000, "edit row")
      await tui.type("d")
      const diff = await tui.until(
        (screen) => screen.includes("math.js") && screen.includes("a + b") && screen.includes("a - b"),
        5_000,
        "real edit diff"
      )
      expect(diff).toContain("Updated math.js")
      await tui.type("v")
      await tui.until((screen) => screen.includes("a + b") && screen.includes("a - b"), 5_000, "split diff")
      await tui.press(key.up)
      await tui.until((screen) => screen.includes("No recorded changes."), 5_000, "previous turn")
      await tui.press(key.escape)
      await tui.type("a new question")
      await tui.until((screen) => /┃\s+a new question/.test(screen), 5_000, "usable composer")
    },
    180_000
  )

  /** Runs the coding turn in a git repository and selects the `Updated math.js` row in the Summary. */
  const editRow = async (options: { readonly sessions?: string } = {}) => {
    const started = await start({ cwd: repository({ git: true }), replay: codingReplay(), ...options })
    await started.tui.type("node check.mjs fails. Fix it and show it passes.")
    await started.tui.press(key.enter)
    await successfulAnswer(started)
    await started.tui.type("/summary")
    await started.tui.press(key.enter)
    await started.tui.until((screen) => screen.includes("Asked:"), 5_000, "summary")
    // Summary opens with the composer focused; Tab gives its rows the keys (#3682).
    await started.tui.press(key.tab)
    await started.tui.until((screen) => screen.includes("u Undo"), 5_000, "summary rows")
    for (let step = 0; step < 8 && !/› .*Updated math\.js/.test(started.tui.screen()); step++) {
      await started.tui.type("j")
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    await started.tui.until((screen) => /› .*Updated math\.js/.test(screen), 5_000, "edit row")
    return started
  }

  it("u on the edit row lists the turn's files, restores math.js, and tells the transcript", async () => {
    const { tui, cwd } = await editRow()
    expect(readFileSync(join(cwd, "math.js"), "utf8")).toContain("a + b")
    await tui.type("u")
    await tui.until(
      (screen) =>
        screen.includes("Undo node check.mjs fails?") && /\[x\] math\.js\s+\+1 −1/.test(screen) &&
        screen.includes("enter Undo math.js"),
      5_000,
      "checklist"
    )
    await tui.press(key.enter)
    await tui.until(
      (screen) => readFileSync(join(cwd, "math.js"), "utf8").includes("a - b") && screen.includes("Undid math.js"),
      10_000,
      "undone"
    )
    await tui.until((screen) => /› .*Undone: Updated math\.js/.test(screen), 5_000, "undone row")
    await tui.press(key.escape)
    await tui.until(
      (screen) => screen.includes("Undid math.js") && !screen.includes("u Undo"),
      5_000,
      "chat note"
    )
    await tui.type("still usable")
    await tui.until((screen) => /┃\s+still usable/.test(screen), 5_000, "usable composer")
  }, 180_000)

  it("Ctrl+K Undo from Chat restores the newest coding turn and then has nothing left", async () => {
    const started = await start({ cwd: repository({ git: true }), replay: codingReplay() })
    const { tui, cwd } = started
    await tui.type("node check.mjs fails. Fix it and show it passes.")
    await tui.press(key.enter)
    await successfulAnswer(started)
    expect(readFileSync(join(cwd, "math.js"), "utf8")).toContain("a + b")
    await tui.press(key.ctrlK)
    await tui.type("undo")
    await tui.until((screen) => /Undo…\s+alt\+u/.test(screen), 5_000, "undo action")
    await tui.press(key.enter)
    await tui.until(
      (screen) => screen.includes("Undo node check.mjs fails?") && screen.includes("[x] math.js"),
      5_000,
      "newest turn checklist"
    )
    await tui.press(key.enter)
    await tui.until(
      (screen) => readFileSync(join(cwd, "math.js"), "utf8").includes("a - b") && screen.includes("Undid math.js"),
      10_000,
      "chat undo receipt"
    )
    await tui.press(key.ctrlK)
    await tui.type("undo")
    await tui.until((screen) => /Undo…\s+alt\+u/.test(screen), 5_000, "second undo action")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Nothing to undo"), 5_000, "already undone")
    await tui.type("still usable")
    await tui.until((screen) => /┃\s+still usable/.test(screen), 5_000, "usable composer")
  }, 180_000)

  it("u refuses when math.js changed since, and changes nothing", async () => {
    const { tui, cwd } = await editRow()
    writeFileSync(join(cwd, "math.js"), "export const add = (a, b) => b + a\n")
    await tui.type("u")
    await tui.until((screen) => screen.includes("Not undone · changed since: math.js"), 10_000, "conflict")
    expect(tui.screen()).not.toContain("Undo node check.mjs fails?")
    expect(readFileSync(join(cwd, "math.js"), "utf8")).toBe("export const add = (a, b) => b + a\n")
  }, 180_000)

  it("u on a turn whose edits cancel out says nothing to undo and stops offering u", async () => {
    const cwd = repository({ git: true })
    const started = await start({
      cwd,
      replay: replayCells([
        `await ctx.call("edit", { path: "math.js", oldString: "a - b", newString: "a + b" });
await ctx.call("edit", { path: "./math.js", oldString: "a + b", newString: "a - b" });
console.log("reverted");`,
        `ctx.done("Tried a + b and reverted it.");`
      ])
    })
    const { tui } = started
    await tui.type("Try a + b in math.js, then put it back.")
    await tui.press(key.enter)
    await successfulAnswer(started, "reverted")
    await tui.type("/summary")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Asked:"), 5_000, "summary")
    await tui.press(key.tab)
    await tui.until((screen) => screen.includes("u Undo"), 5_000, "summary rows")
    for (let step = 0; step < 8 && !/› .*Updated math\.js/.test(tui.screen()); step++) {
      await tui.type("j")
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    await tui.until((screen) => /› .*Updated math\.js/.test(screen), 5_000, "edit row")
    await tui.type("u")
    await tui.until(
      (screen) => screen.includes("Nothing to undo") && !screen.includes("u Undo"),
      10_000,
      "nothing to undo"
    )
    expect(tui.screen()).not.toContain("[x]")
    expect(readFileSync(join(cwd, "math.js"), "utf8")).toBe("export const add = (a, b) => a - b\n")
  }, 180_000)

  it("space unchecks a file and esc in the undo checklist changes nothing", async () => {
    const { tui, cwd } = await editRow()
    await tui.type("u")
    await tui.until((screen) => screen.includes("[x] math.js"), 5_000, "checklist")
    await tui.press(" ")
    await tui.until((screen) => screen.includes("[ ] math.js") && !screen.includes("enter Undo"), 5_000, "unchecked")
    await tui.press(key.enter)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(tui.screen()).toContain("[ ] math.js")
    await tui.press(key.escape)
    await tui.until((screen) => !screen.includes("math.js  +1 −1"), 5_000, "closed")
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(readFileSync(join(cwd, "math.js"), "utf8")).toContain("a + b")
    expect(tui.screen()).not.toContain("Undid")
  }, 180_000)

  it("u refuses while a turn runs, and the composer stays usable", async () => {
    const { tui } = await start({ holdMs: 60_000 })
    await tui.type("node check.mjs fails. Fix it and show it passes.")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("esc Interrupt"), 10_000, "running turn")
    await tui.press(key.ctrlS)
    // Summary opens with the composer focused; Tab gives its rows the keys (#3682).
    await tui.press(key.tab)
    // Nothing can be undone while the turn runs, so the footer offers no u.
    await tui.until((screen) => screen.includes("enter Expand row") && !screen.includes("u Undo"), 5_000, "summary")
    await tui.type("u")
    await tui.until((screen) => screen.includes("Stop running work first"), 5_000, "busy")
    await tui.press(key.escape)
    await tui.type("still usable")
    await tui.until((screen) => /┃\s+still usable/.test(screen), 5_000, "usable composer")
  }, 60_000)

  it("keeps the undo across a restart", async () => {
    const first = await editRow()
    await first.tui.type("u")
    await first.tui.until((screen) => screen.includes("[x] math.js"), 5_000, "checklist")
    await first.tui.press(key.enter)
    await first.tui.until((screen) => screen.includes("Undid math.js"), 10_000, "undone")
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
    await tui.until((screen) => screen.includes("Undid math.js"), 20_000, "restored note")
    await tui.type("/summary")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Undone: Updated math.js"), 5_000, "restored row")
    await tui.press(key.tab)
    await tui.until((screen) => screen.includes("enter Expand row"), 5_000, "summary rows")
    for (let step = 0; step < 8 && !/› .*Undone: Updated math\.js/.test(tui.screen()); step++) {
      await tui.type("j")
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    await tui.until(
      (screen) => /› .*Undone: Updated math\.js/.test(screen) && !screen.includes("u Undo"),
      5_000,
      "undone row"
    )
    await tui.type("u")
    await tui.until((screen) => screen.includes("Nothing to undo"), 5_000, "nothing to undo")
  }, 180_000)

  it("d and u on the settled chat card review the run's diff and undo it; the card reads undone", async () => {
    const cwd = repository()
    const tui = await openTerminal({
      cwd,
      command: `${bunCommand} ${join(app, "e2e", "workspace-fixture.tsx")}`,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        SMITHERS_TUI_SESSION_DIR: mkdtempSync(join(tmpdir(), "tui-card-undo-"))
      }
    })
    await tui.until(drawn, 20_000, "first draw")
    await tui.type("delegate fix")
    await tui.press(key.enter)
    await tui.until((screen) => /✓ Fixer ·/.test(screen) && screen.includes("math.js +1 −1"), 10_000, "worker done")
    await tui.press(key.tab)
    await tui.until((screen) => screen.includes("d Diff  u Undo  enter Open"), 5_000, "card focused")
    await tui.type("d")
    await tui.until(
      (screen) =>
        screen.includes("Fixer  1 file +1 −1") && screen.includes("math.js  +1 −1") && screen.includes("a + b") &&
        screen.includes("u Undo  esc Back"),
      5_000,
      "diff"
    )
    await tui.type("u")
    await tui.until(
      (screen) => screen.includes("Undo Fixer?") && screen.includes("enter Undo math.js  esc Back"),
      5_000,
      "checklist"
    )
    await tui.press(key.enter)
    await tui.until(
      (screen) =>
        readFileSync(join(cwd, "math.js"), "utf8").includes("a - b") && /Fixer · .*undone/.test(screen) &&
        screen.includes("Undid math.js"),
      10_000,
      "undone card"
    )
    await tui.press(key.tab)
    await tui.until((screen) => screen.includes("d Diff  enter Open") && !screen.includes("u Undo"), 5_000, "no undo")
    await tui.type("d")
    await tui.until((screen) => screen.includes("Fixer  1 file +1 −1 · undone"), 5_000, "undone diff")
    await tui.press(key.escape)
    await tui.until((screen) => screen.includes("Ask Smithers"), 5_000, "back to chat")
  }, 60_000)

  it("Ctrl+K finds a settled worker's run diff from Chat and undoes that worker", async () => {
    const cwd = repository()
    const tui = await openTerminal({
      cwd,
      command: `${bunCommand} ${join(app, "e2e", "workspace-fixture.tsx")}`,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        SMITHERS_TUI_SESSION_DIR: mkdtempSync(join(tmpdir(), "tui-palette-run-diff-"))
      }
    })
    await tui.until(drawn, 20_000, "first draw")
    await tui.type("delegate fix")
    await tui.press(key.enter)
    await tui.until((screen) => /✓ Fixer ·/.test(screen) && screen.includes("math.js +1 −1"), 10_000, "worker done")
    await tui.press(key.ctrlK)
    await tui.type("diff fixer")
    await tui.until((screen) => /Diff\s+d\s+Fixer/.test(screen), 5_000, "worker diff action")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Fixer  1 file +1 −1") && screen.includes("a + b"), 5_000, "run diff")
    await tui.press(key.ctrlK)
    await tui.type("undo")
    await tui.until((screen) => /Undo…\s+alt\+u/.test(screen), 5_000, "review undo action")
    await tui.press(key.enter)
    await tui.until(
      (screen) => screen.includes("Undo Fixer?") && screen.includes("[x] math.js"),
      5_000,
      "worker checklist"
    )
    await tui.press(key.enter)
    await tui.until(
      (screen) => readFileSync(join(cwd, "math.js"), "utf8").includes("a - b") && screen.includes("Undid math.js"),
      10_000,
      "worker undo receipt"
    )
  }, 60_000)

  it("Alt+U in a worker tab undoes the worker's edit and records it in the worker file", async () => {
    const cwd = repository()
    const sessions = mkdtempSync(join(tmpdir(), "tui-worker-undo-"))
    const tui = await openTerminal({
      cwd,
      command: `${bunCommand} ${join(app, "e2e", "workspace-fixture.tsx")}`,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", SMITHERS_TUI_SESSION_DIR: sessions }
    })
    await tui.until(drawn, 20_000, "first draw")
    await tui.type("delegate fix")
    await tui.press(key.enter)
    await tui.until(
      (screen) => /✓ Fixer ·/.test(screen) && screen.includes("math.js +1 −1"),
      10_000,
      "worker done"
    )
    expect(readFileSync(join(cwd, "math.js"), "utf8")).toContain("a + b")
    await tui.press(key.ctrlK)
    await tui.type("tab:fix")
    await tui.until((screen) => screen.includes("Search") && /Fixer\s+done/.test(screen), 5_000, "tab row")
    await tui.press(key.enter)
    await tui.until(
      (screen) => screen.includes("Continue Fixer") && workerTab("Fixer")(screen),
      5_000,
      "worker tab"
    )
    // Alt+V shows the run's diff; the composer keeps its draft under it.
    await tui.type("draft")
    await tui.press("\x1bv")
    await tui.until((screen) => screen.includes("Fixer  1 file +1 −1") && screen.includes("a + b"), 5_000, "run diff")
    await tui.press(key.escape)
    await tui.until((screen) => screen.includes("Continue Fixer") || screen.includes("draft"), 5_000, "back to tab")
    expect(tui.screen()).toContain("draft")
    await tui.press(key.tab)
    await tui.until((screen) => screen.includes("alt+v Diff  alt+u Undo"), 5_000, "worker rows")
    // Alt+U undoes the whole run, whatever row the view shows.
    await tui.press("\x1bu")
    await tui.until((screen) => screen.includes("Undo Fixer?") && screen.includes("[x] math.js"), 5_000, "checklist")
    await tui.press(key.enter)
    await tui.until(
      (screen) => readFileSync(join(cwd, "math.js"), "utf8").includes("a - b") && screen.includes("Undid math.js"),
      10_000,
      "undone"
    )
    const folder = sessionFolder(sessions)
    const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    const chat = lines(join(folder, readdirSync(folder).find((name) => name.endsWith(".jsonl"))!))
    expect(chat.filter((record) => record.type === "undo")).toMatchObject([{ tab: "fixer", paths: ["math.js"] }])
    const worker = lines(join(folder, "workers", readdirSync(join(folder, "workers"))[0]!))
    expect(worker.filter((record) => record.type === "undo")).toMatchObject([{ paths: ["math.js"] }])
    await tui.until((screen) => screen.includes("alt+v Diff") && !screen.includes("alt+u Undo"), 5_000, "no undo left")
    await tui.press("\x1bu")
    await tui.until((screen) => screen.includes("Nothing to undo"), 5_000, "nothing to undo")
  }, 60_000)

  it("undo refuses while a project flow is active", async () => {
    const cwd = repository()
    const tui = await openTerminal({
      cwd,
      command: `${bunCommand} ${join(app, "e2e", "workspace-fixture.tsx")}`,
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, SMITHERS_TUI_SESSION_DIR: join(cwd, "sessions") }
    })
    await tui.until(drawn, 20_000)
    await tui.type("delegate fix")
    await tui.press(key.enter)
    await tui.until((screen) => /✓ Fixer ·/.test(screen) && screen.includes("math.js +1 −1"))
    await tui.type("/flow review title=x")
    await tui.press(key.enter)
    await tui.until((screen) => /[◐◓◑◒] review · \d+m?s/.test(screen))
    // /tabs left with 39e43c0fe4; Ctrl+K opens the worker tab. Its actions take Alt (573ce2ed81).
    await tui.press(key.ctrlK)
    await tui.type("tab:fix")
    await tui.until((screen) => screen.includes("Search") && /Fixer\s+done/.test(screen), 5_000, "tab row")
    await tui.press(key.enter)
    await tui.until(workerTab("Fixer"), 5_000, "worker tab")
    await tui.press(key.tab)
    await tui.until(
      (screen) => screen.includes("alt+v Diff") && !screen.includes("alt+u Undo"),
      5_000,
      "worker rows"
    )
    await tui.press("\x1bu")
    const screen = await tui.until((screen) =>
      screen.includes("Stop running work first") || screen.includes("Undo Fixer?")
    )
    expect(screen).toContain("Stop running work first")
    expect(screen).not.toContain("Undo Fixer?")
    expect(readFileSync(join(cwd, "math.js"), "utf8")).toContain("a + b")
  }, 60_000)

  it("undo refuses a FIFO and leaves chat usable", async () => {
    const { tui, cwd } = await editRow()
    rmSync(join(cwd, "math.js"))
    if (spawnSync("mkfifo", [join(cwd, "math.js")]).status !== 0) throw new Error("mkfifo failed")
    await tui.type("u")
    await tui.until((screen) => screen.includes("changed since: math.js"), 5_000, "undo refused")
    await tui.press(key.escape)
    await tui.type("/new")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("New conversation started"), 5_000, "new session")
  }, 60_000)

  it("/new is refused while an undo is pending and starts a session once it settles", async () => {
    const cwd = repository()
    const sessions = mkdtempSync(join(tmpdir(), "tui-undo-hold-"))
    const gate = join(sessions, "release-undo")
    const tui = await openTerminal({
      cwd,
      command: `${bunCommand} ${join(app, "e2e", "undo-hold-fixture.ts")}`,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        SMITHERS_TUI_SESSION_DIR: sessions,
        SMITHERS_TUI_UNDO_HOLD: gate
      }
    })
    await tui.until(drawn, 20_000, "first draw")
    await tui.type("delegate fix")
    await tui.press(key.enter)
    await tui.until(
      (screen) => /✓ Fixer ·/.test(screen) && screen.includes("math.js +1 −1"),
      10_000,
      "worker done"
    )
    await tui.press(key.ctrlK)
    await tui.type("tab:fix")
    await tui.until((screen) => screen.includes("Search") && /Fixer\s+done/.test(screen), 5_000, "tab row")
    await tui.press(key.enter)
    await tui.until(workerTab("Fixer"), 5_000, "worker tab")
    // The tab's composer has focus; its undo key is Alt+U (573ce2ed81).
    await tui.press("\x1bu")
    await tui.until((screen) => screen.includes("Undo Fixer?"), 5_000, "checklist")
    await tui.press(key.enter)
    await tui.until(() => existsSync(`${gate}.held`), 5_000, "undo held")
    await tui.press(key.escape)
    await tui.type("/new")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Stop running work first"), 5_000, "refused")
    expect(tui.screen()).not.toContain("New conversation started")
    expect(readdirSync(sessions, { withFileTypes: true }).filter((entry) => entry.isDirectory())).toHaveLength(1)
    expect(readFileSync(join(cwd, "math.js"), "utf8")).toContain("a + b")
    writeFileSync(gate, "")
    await tui.until(
      (screen) => readFileSync(join(cwd, "math.js"), "utf8").includes("a - b") && screen.includes("Undid math.js"),
      10_000,
      "undone"
    )
    await tui.type("/new")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("New conversation started"), 5_000, "new session")
  }, 60_000)

  it("renders agent-authored UI from a real cell and restores it after restart", async () => {
    const cwd = repository()
    const sessions = mkdtempSync(join(tmpdir(), "tui-panels-"))
    const recording = join(sessions, "ui-reply.jsonl")
    const panel = {
      id: "checks",
      title: "Checks",
      summary: "The addition check passed.",
      rows: [{
        id: "addition",
        label: "Checked addition",
        status: "done",
        details: [{ kind: "code", language: "javascript", code: "assert(add(2, 3) === 5)" }]
      }]
    }
    const reply = `\`\`\`javascript\nconst shown = await ctx.call("ui.publish", ${
      JSON.stringify(panel)
    }); if (shown.ok === false) throw new Error(JSON.stringify(shown)); ctx.done("Published the checks view.")\n\`\`\``
    writeFileSync(
      recording,
      [
        { at: 1, event: { _tag: "model-requested" } },
        { at: 2, event: { _tag: "model-delta", delta: { type: "text-delta", id: "reply", text: reply } } },
        { at: 3, event: { _tag: "model-settled", message: { stopReason: "stop" } } }
      ].map((record) => JSON.stringify(record)).join("\n")
    )
    const launch = async (resume: boolean) => {
      const tui = await openTerminal({
        cwd,
        command: `${bunCommand} ${join(app, "src", "main.tsx")} ${cwd} ${resume ? "-c" : ""}`,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          SMITHERS_TUI_APPROVE: "all",
          SMITHERS_TUI_REPLAY: recording,
          SMITHERS_TUI_SESSION_DIR: sessions
        }
      })
      await tui.until(drawn, 20_000, "first draw")
      return tui
    }
    const first = await launch(false)
    await first.type("Build a checks view")
    await first.press(key.enter)
    await first.until(
      (screen) => idle(screen) && screen.includes("Published the checks view."),
      30_000,
      "runtime UI published"
    )
    await first.press(key.ctrlK)
    await first.type("Checks")
    await first.until((screen) => screen.includes("esc Back"), 5_000, "search open")
    await first.press(key.enter)
    await first.until(
      (screen) => screen.includes("The addition check passed.") && screen.includes("Checked addition"),
      5_000,
      "custom view"
    )
    await first.type("l")
    await first.until((screen) => screen.includes("assert(add(2, 3) === 5)"), 5_000, "custom code")
    await first.stop()
    const resumed = await launch(true)
    await resumed.press(key.ctrlK)
    await resumed.type("Checks")
    await resumed.until((screen) => screen.includes("esc Back"), 5_000, "search open")
    await resumed.press(key.enter)
    await resumed.until((screen) => screen.includes("The addition check passed."), 5_000, "persisted custom view")
  }, 90_000)
})

it(
  "keeps chat usable through an unresolved worker, deduplicates its run, and settles its host card on cancellation",
  async () => {
    const cwd = repository()
    const sessions = mkdtempSync(join(tmpdir(), "tui-background-"))
    const tui = await openTerminal({
      cwd,
      command: `${bunCommand} ${join(app, "e2e", "workspace-fixture.tsx")}`,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", SMITHERS_TUI_SESSION_DIR: sessions }
    })
    await tui.until(drawn, 20_000, "first draw")
    await tui.type("investigate")
    await tui.press(key.enter)
    await tui.until(
      (screen) => /Investigation · \d+m?s/.test(screen),
      5_000,
      "worker card running"
    )
    expect(tui.screen()).not.toContain("Requested the investigation.")
    await tui.type("hello")
    await tui.press(key.enter)
    await tui.until(
      (screen) => screen.includes("Still here.") && /Investigation · \d+m?s/.test(screen),
      5_000,
      "second chat turn during background work"
    )
    await tui.until(
      (screen) => /[◐◓◑◒] Investigation ·/.test(screen),
      5_000,
      "the worker's card in the chat"
    )
    expect(tui.screen()).not.toContain("Running 1 subagent")
    await tui.type("/filter")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Filter chat") && screen.includes("Show all"), 5_000, "filter dialog")
    // The first kind is Messages.
    await tui.press(key.down)
    await tui.press(key.enter)
    await tui.press(key.escape)
    await tui.until(
      (screen) =>
        screen.includes("filtered") && screen.includes("Still here.") && !screen.includes("investigate") &&
        /[◐◓◑◒] Investigation ·/.test(screen),
      5_000,
      "messages hidden by the filter, the card kept"
    )
    await tui.type("/filter")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Filter chat"), 5_000, "filter dialog again")
    await tui.press(key.enter)
    await tui.press(key.escape)
    await tui.until(
      (screen) => !screen.includes("filtered") && screen.includes("investigate"),
      5_000,
      "show all restores the messages"
    )
    const folder = sessionFolder(sessions)
    const records = readFileSync(join(folder, readdirSync(folder).find((name) => name.endsWith(".jsonl"))!), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line))
    const requests = records.filter((record) => record.type === "tab" && record.tab.status === "requested")
    // Describing a pending request may append a newer version of the same
    // tab. Deduplication promises one worker identity and one execution file.
    expect([...new Set(requests.map((record) => record.tab.id))]).toEqual(["investigation"])
    expect(new Set(requests.map((record) => record.tab.file)).size).toBe(1)
    expect(readdirSync(join(folder, "workers"))).toHaveLength(1)
    await tui.press(key.ctrlK)
    await tui.type("tab:inv")
    await tui.until((screen) => screen.includes("Search") && /Investigation\s+running/.test(screen), 5_000, "tab row")
    await tui.press(key.enter)
    await tui.until(
      (screen) => screen.includes("x Stop") && workerTab("Investigation")(screen),
      5_000,
      "inspect running worker"
    )
    await tui.press("\x1bx")
    await tui.until((screen) => screen.includes("Stop Investigation?"), 5_000, "stop confirmation")
    await tui.press(key.enter)
    await tui.until(
      (screen) => screen.includes("■ stopped") && screen.includes("r Resume"),
      5_000,
      "actual worker settlement"
    )
    await tui.press(key.escape)
    await tui.until(
      (screen) =>
        screen.includes("Still here.") && /■ Investigation · stopped ·/.test(screen) && !screen.includes("r Resume"),
      5_000,
      "escape returns to chat"
    )
    await tui.type("still usable")
    await tui.until((screen) => /┃\s+still usable/.test(screen), 5_000, "composer after cancellation")
  },
  60_000
)
