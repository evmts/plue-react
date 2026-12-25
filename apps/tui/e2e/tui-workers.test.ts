import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Approvals from "../src/approvals.ts"
import * as Session from "../src/session.ts"
import { bunCommand, drawn, key, Tui, workerTab } from "./tmux.ts"
import {
  app,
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

describe("worker tabs", () => {
  const launch = async () => {
    const tui = await openTerminal({
      cwd: repository(),
      command: `${bunCommand} ${join(app, "e2e", "workspace-fixture.tsx")}`,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        SMITHERS_TUI_SESSION_DIR: mkdtempSync(join(tmpdir(), "tui-tabs-"))
      }
    })
    await tui.until(drawn, 20_000, "first draw")
    await tui.type("investigate")
    await tui.press(key.enter)
    await tui.until((screen) => /[◐◓◑◒] Investigation ·/.test(screen), 5_000, "worker card")
    await tui.click("Investigation")
    await tui.until((screen) => screen.includes("x Stop") && screen.includes("s Steer"), 5_000, "worker tab by click")
    return tui
  }

  it("heads a running worker with its status, model and clock, and renders its transcript", async () => {
    const tui = await launch()
    await tui.until(
      (screen) => /worker · \d+(?:ms|s)\b/.test(screen) && screen.includes("Investigate the failing check."),
      5_000,
      "header and transcript"
    )
  }, 60_000)

  it("steers a running worker from its tab and goes back to the chat from its breadcrumb", async () => {
    const tui = await launch()
    await tui.until((screen) => screen.includes("steer ↳ Investigation"), 5_000, "steer composer")
    await tui.type("also check the docs")
    await tui.press(key.enter)
    await tui.until(
      (screen) => screen.includes("also check the docs") && screen.includes("steering"),
      5_000,
      "steer in the worker transcript"
    )
    // Steering ends with the tab it started in.
    await tui.press("\x1b[1;5D")
    await tui.until((screen) => !screen.includes("steer ↳"), 5_000, "steering ends on leaving")
    await tui.press("\x1b[1;5C")
    await tui.until(
      (screen) => screen.includes("alt+s Steer") && screen.includes("steer ↳"),
      5_000,
      "back with the worker composer"
    )
    await tui.until(workerTab("Investigation"), 5_000, "breadcrumb")
    await tui.click("Back (ctrl+y)")
    await tui.until(
      (screen) => /[◐◓◑◒] Investigation ·/.test(screen) && !screen.includes("Back (ctrl+y)"),
      5_000,
      "chat"
    )
  }, 60_000)

  it("goes back with ctrl+y, opens a card from the chat with enter, and shows it in the Summary overview", async () => {
    const tui = await launch()
    await tui.press("\x19")
    await tui.until(
      (screen) => /[◐◓◑◒] Investigation ·/.test(screen) && !screen.includes("Back (ctrl+y)"),
      5_000,
      "ctrl+y to the chat"
    )
    await tui.press(key.tab)
    // A focused worker card lists that card's keys, without esc (5277844998).
    await tui.until((screen) => screen.includes("enter Open") && screen.includes("↑↓←→ Card"), 5_000, "focused card")
    await tui.press(key.enter)
    await tui.until(workerTab("Investigation"), 5_000, "enter opens the worker")
    await tui.press("\x19")
    await tui.press(key.ctrlS)
    // Summary opens with the composer focused; the first Tab focuses its rows (#3682).
    await tui.press(key.tab)
    await tui.until(
      (screen) => screen.includes("tree") && /Chat/.test(screen) && screen.includes("tab Pane"),
      5_000,
      "overview"
    )
    await tui.press(key.tab)
    await tui.until((screen) => /[◐◓◑◒] Investigation ·/.test(screen), 5_000, "the branch's card")
    await tui.press(key.escape)
    await tui.until((screen) => /[◐◓◑◒] Investigation ·/.test(screen), 5_000, "esc closes")
  }, 60_000)

  it("opens the Summary on the worker with ctrl+s and returns to its tab", async () => {
    const tui = await launch()
    await tui.press(key.ctrlS)
    // Summary opens with the composer focused; Tab focuses its rows (#3682).
    await tui.press(key.tab)
    // The cards pane is the selected row's: the worker's, not the chat's review.
    await tui.until(
      (screen) => screen.includes("tab Pane") && /[◐◓◑◒] Investigation ·/.test(screen),
      5_000,
      "overview on the worker"
    )
    await tui.press(key.ctrlS)
    await tui.until(
      (screen) => workerTab("Investigation")(screen) && screen.includes("esc Chat"),
      5_000,
      "the worker's tab, its panel with the keys"
    )
  }, 60_000)

  for (const action of ["alt+s"]) {
    it(`keeps typeahead after the worker's ${action} focus action`, async () => {
      const tui = await launch()
      await tui.press("\x1bskeep-this-worker-draft")
      await tui.until(
        (screen) => /┃\s+keep-this-worker-draft/.test(screen),
        5_000,
        "worker action keeps complete draft"
      )
      expect(tui.screen().includes("steer ↳ Investigation")).toBe(true)
    }, 60_000)
  }
})

describe("flows", () => {
  const ctrlRight = "\x1b[1;5C"
  const open = async () => {
    const cwd = repository()
    const sessions = mkdtempSync(join(tmpdir(), "tui-flows-"))
    const tui = await openTerminal({
      cwd,
      command: `${bunCommand} ${join(app, "e2e", "workspace-fixture.tsx")}`,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", SMITHERS_TUI_SESSION_DIR: sessions }
    })
    await tui.until(drawn, 20_000, "first draw")
    return { tui, sessions }
  }

  it("runs a flow from /flows through its form without blocking chat", async () => {
    const { tui } = await open()
    await tui.type("/flows")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Review a change"), 5_000, "flows dialog")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Title"), 5_000, "form field")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Needs: Title"), 5_000, "missing field")
    await tui.type("x")
    await tui.press(key.enter)
    // The run reports in the chat, not in a toast.
    await tui.until((screen) => /[◐◓◑◒] review · \d+m?s/.test(screen), 5_000, "running card")
    expect(tui.screen()).not.toContain("review · running")
    await tui.type("hello")
    await tui.until((screen) => /┃\s+hello/.test(screen), 5_000, "composer usable while the flow runs")
    await tui.press(ctrlRight)
    await tui.press(ctrlRight)
    await tui.until((screen) => !screen.includes("r Resume") && screen.includes("x Stop"), 5_000, "flow tab footer")
    await tui.type("x")
    await tui.until(
      // A cancelled run's tab reads `stopped`, as flows.test.ts pins for a watch-settled cancel.
      (screen) => /^\s*stopped\s*$/m.test(screen) && screen.includes("■ review") && screen.includes("r Resume"),
      5_000,
      "settled from the watch"
    )
  }, 60_000)

  it("a flow form yields to chat: Esc and Ctrl+Right close it and the run stays parked", async () => {
    const { tui } = await open()
    await tui.type("/flow review")
    await tui.press(key.enter)
    await tui.until((screen) => /┃\s+Title/.test(screen), 5_000, "form")
    await tui.press(key.escape)
    await tui.type("hello")
    await tui.until((screen) => /┃\s+hello/.test(screen), 5_000, "composer after Esc")
    await tui.press(key.ctrlC)
    await tui.press(ctrlRight)
    await tui.press(ctrlRight)
    await tui.until((screen) => !screen.includes("r Resume") && screen.includes("x Stop"), 5_000, "flow tab footer")
    await tui.type("a")
    await tui.until((screen) => /┃\s+Title/.test(screen), 5_000, "form reopened")
    await tui.press(ctrlRight)
    await tui.type("again")
    await tui.until((screen) => /┃\s+again/.test(screen), 5_000, "composer after Ctrl+Right")
    expect(tui.screen()).not.toContain("cancelled")
    expect(tui.screen()).toMatch(/[◐◓◑◒◌] review/)
  }, 60_000)

  it("keeps typeahead when a flow tab reopens its input form", async () => {
    const { tui } = await open()
    await tui.type("/flow review")
    await tui.press(key.enter)
    await tui.until((screen) => /┃\s+Title/.test(screen), 5_000, "form")
    await tui.press(key.escape)
    await tui.press(ctrlRight + ctrlRight)
    await tui.until((screen) => !screen.includes("r Resume") && screen.includes("x Stop"), 5_000, "flow tab")
    await tui.press("a" + "all-form-characters")
    await tui.until((screen) => screen.includes("all-form-characters"), 5_000, "complete form field")
  }, 60_000)

  it("a run parked on its form never blocks /new", async () => {
    const { tui } = await open()
    await tui.type("/flow review")
    await tui.press(key.enter)
    await tui.until((screen) => /┃\s+Title/.test(screen), 5_000, "form")
    await tui.press(key.escape)
    await tui.until((screen) => /[◐◓◑◒◌] review · asks/.test(screen), 5_000, "parked card")
    await tui.type("/new")
    await tui.press(key.enter)
    const screen = await tui.until(
      (screen) => screen.includes("New conversation started") || screen.includes("Stop running work first"),
      5_000,
      "new session"
    )
    expect(screen).toContain("New conversation started")
  }, 60_000)

  it("/smithers without a repository or apps here says so and opens nothing", async () => {
    const { tui } = await open()
    const tabBar = (screen: string) => screen.split("\n").find((line) => /Chat\s+Summary/.test(line)) ?? ""
    await tui.type("/smithers")
    await tui.press(key.escape)
    await tui.press(key.enter)
    const screen = await tui.until(
      (screen) => screen.includes("No Smithers repository or apps here"),
      5_000,
      "nothing on Smithers"
    )
    expect(tabBar(screen)).not.toContain("Smithers")
    expect(screen).not.toMatch(/\d+ flows · \d+ active/)
  }, 30_000)

  it("offers the directory's flows in the / menu", async () => {
    const { tui } = await open()
    await tui.type("/rev")
    await tui.until(
      (screen) => screen.includes("/flow review") && screen.includes("Review a change"),
      5_000,
      "flow in menu"
    )
  }, 30_000)
})

describe("approvals", () => {
  it("project flows use approval rows without blocking the composer", async () => {
    const cwd = repository()
    const folder = join(cwd, ".smithers", "flows", "consequential")
    mkdirSync(folder, { recursive: true })
    writeFileSync(
      join(folder, "flow.ts"),
      readFileSync(join(app, "test", "fixtures", "flows-project", ".smithers", "flows", "consequential", "flow.ts"))
    )
    symlinkSync(join(app, "..", "..", "node_modules"), join(cwd, "node_modules"))
    const started = await start({ cwd, approve: "ask" })
    await started.tui.type("/flow consequential")
    await started.tui.press(key.enter)
    const asked = (screen: string) => screen.includes("fs:write:/**") && screen.includes("n Deny")
    const launched = await started.tui.until(
      (screen) => asked(screen) || screen.includes("✗ consequential"),
      30_000,
      "approval row"
    )
    if (!asked(launched)) {
      // A launch failure never asks; its reason is on the flow's run, opened from its card.
      await started.tui.click("✗ consequential")
      await started.tui.press(key.enter)
      throw new Error(
        `consequential failed before asking:\n${await started.tui.until(
          (screen) => screen.includes("· failed"),
          5_000,
          "flow tab"
        )}`
      )
    }
    await started.tui.type("draft")
    await started.tui.until((screen) => /┃\s+draft/.test(screen) && !screen.includes("n Deny"))
    await started.tui.press(key.ctrlC)
    await started.tui.until((screen) => screen.includes("n Deny"))
    await started.tui.press("n")
    await started.tui.until((screen) =>
      // The chat card names the failure (fda9ee5bd8).
      /✗ consequential · \d+m?s · failed: consequential was not approved/.test(screen) && !screen.includes("n Deny")
    )
    const sessions = sessionFolder(started.sessions)
    const records = Session.load(join(sessions, readdirSync(sessions).find((name) => name.endsWith(".jsonl"))!))
    expect(records.filter((record) => record.type === "flow").every((record) => record.run.runId === undefined)).toBe(
      true
    )
  }, 60_000)

  it("advertised approval keys work with Summary focus", async () => {
    const cwd = repository()
    const tui = await openTerminal({
      cwd,
      command: `${bunCommand} ${join(app, "e2e", "approval-fixture.tsx")}`,
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, SMITHERS_TUI_SESSION_DIR: join(cwd, "sessions") }
    })
    await tui.until(drawn, 20_000)
    await tui.type("run")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("? run true") && screen.includes("n Deny"))
    await tui.press(key.ctrlS)
    // The approval owns the keys, so the footer advertises it over the panel.
    await tui.until((screen) => screen.includes("Asked: run") && screen.includes("n Deny"))
    await tui.press("n")
    await Bun.sleep(600)
    expect(tui.screen()).not.toContain("? run true")
    const folder = sessionFolder(join(cwd, "sessions"))
    const file = join(folder, readdirSync(folder).find((name) => name.endsWith(".jsonl"))!)
    const outcome = Session.load(file).findLast((record) => record.type === "outcome")
    expect(outcome).toMatchObject({ type: "outcome", outcome: { answer: "Choice: deny" } })
  }, 60_000)

  it(
    "a focused panel's a sends its action to the agent as text, never granting an approval or running a shell",
    async () => {
      const cwd = repository()
      const tui = await openTerminal({
        cwd,
        command: `${bunCommand} ${join(app, "e2e", "panel-action-fixture.tsx")}`,
        env: { PATH: process.env.PATH!, HOME: process.env.HOME!, SMITHERS_TUI_SESSION_DIR: join(cwd, "sessions") }
      })
      await tui.until(drawn, 20_000)
      await tui.type("publish")
      await tui.press(key.enter)
      // A view's tab shows in the strip only while it is open (544e463dd7); the steps below reach it.
      await tui.until((screen) => screen.includes("n Deny"), 10_000, "approval")
      for (let index = 0; index < 4 && !tui.screen().includes("One action."); index++) {
        await tui.press("\x1b[1;5C")
        await Bun.sleep(200)
      }
      await tui.until(
        (screen) =>
          screen.includes("One action.") && screen.includes("n Deny") && !screen.includes("a Allow commands this run"),
        5_000,
        "panel focused"
      )
      await Bun.sleep(600)
      await tui.press("a")
      await tui.until((screen) => screen.includes("a Allow commands this run"), 5_000, "panel released")
      for (let index = 0; index < 4 && !tui.screen().includes("steering"); index++) {
        await tui.press("\x1b[1;5D")
        await Bun.sleep(200)
      }
      await tui.until(
        (screen) => /┃\s+!touch pwned/.test(screen) && screen.includes("steering"),
        5_000,
        "action sent as a message"
      )
      await Bun.sleep(500)
      expect(readFileSync(join(cwd, "host.log"), "utf8")).not.toContain("reply")
      expect(existsSync(join(cwd, "pwned"))).toBe(false)
    },
    60_000
  )

  const prompt = "node check.mjs fails. Fix it and show it passes."
  const asking = /\? (run|edit|write|apply_patch) [\s\S]*?y Allow once/

  /** Answers every approval with `answer` until the turn is idle. */
  const answerAll = async (tui: Tui, answer: (screen: string) => string) => {
    // A denied replay keeps issuing recorded calls until its frame budget ends.
    for (let index = 0; index < 200; index++) {
      const screen = await tui.until((screen) => asking.test(screen) || idle(screen), 120_000, "approval or idle")
      if (!asking.test(screen)) return screen
      const shown = screen.match(asking)![0]
      await tui.press(answer(screen))
      // Wait for the answered row to leave, or a pressed key would land in
      // the editor. A new request can read the same, so this only bounds it.
      await tui.until((screen) => screen.match(asking)?.[0] !== shown, 2_000, "answered row").catch(() => undefined)
    }
    throw new Error(`too many approvals; screen:\n${tui.screen()}`)
  }

  it("asks once per distinct command and for the edit, showing its lines; y is remembered for the run", async () => {
    const { tui, cwd } = await start({ cwd: repository({ git: true }), approve: "ask" })
    await tui.type(prompt)
    await tui.press(key.enter)
    await tui.until((screen) => asking.test(screen), 60_000, "first approval")
    expect(readFileSync(join(cwd, "math.js"), "utf8")).toContain("a - b")
    const asked: Array<string> = []
    await answerAll(tui, (screen) => {
      asked.push(screen.match(asking)![0].replace(/\s+/g, " "))
      return "y"
    })
    // A script asks once and the edit asks; the listed read-only Git chain runs unasked (#3669).
    expect(asked).toEqual([
      "? run cd . && node check.mjs y Allow once",
      "? edit math.js +1 −1 - export const add = (a, b) => a - b + export const add = (a, b) => a + b y Allow once"
    ])
    expect(readFileSync(join(cwd, "math.js"), "utf8")).toContain("a + b")
  }, 240_000)

  it("n denies: nothing changes and the call shows denied", async () => {
    const { tui, cwd, sessions } = await start({ approve: "ask" })
    await tui.type(prompt)
    await tui.press(key.enter)
    await tui.until((screen) => asking.test(screen), 60_000, "first approval")
    await tui.press("n")
    const folder = sessionFolder(sessions)
    const file = join(folder, readdirSync(folder).find((name) => name.endsWith(".jsonl"))!)
    await tui.until(
      () =>
        Session.load(file).some((record) =>
          record.type === "event" && record.event._tag === "cell-call-settled" &&
          record.event.result.code === "capability_refused" && record.event.result.message?.startsWith("Denied:")
        ),
      10_000,
      "denial receipt"
    )
    // The recording repeats after a refusal. Stop once the real denial is durable.
    await tui.press(key.escape)
    const screen = await tui.until(idle, 10_000, "stopped replay")
    expect(screen).not.toMatch(/┃[ \t]+n[ \t]*$/m)
    expect(readFileSync(join(cwd, "math.js"), "utf8")).toBe("export const add = (a, b) => a - b\n")
    await tui.press(key.ctrlO)
    await tui.until((screen) => screen.includes("Not approved."), 10_000, "denied call")
  }, 90_000)

  it("never eats typing, and answers once the editor is empty", async () => {
    const { tui } = await start({ approve: "ask" })
    await tui.type(prompt)
    await tui.press(key.enter)
    await tui.until((screen) => asking.test(screen), 60_000, "first approval")
    const before = tui.screen().match(asking)![0]
    await tui.type("hy")
    const typed = await tui.until((screen) => /┃\s+hy/.test(screen), 5_000, "typed draft")
    expect(typed).not.toMatch(asking)
    expect(typed).toContain("? run")
    await tui.press(key.ctrlC)
    const ready = await tui.until(
      (screen) => !/┃\s+hy/.test(screen) && asking.test(screen),
      5_000,
      "cleared draft and armed approval"
    )
    expect(ready.match(asking)?.[0]).toBe(before)
    await tui.press("y")
    await tui.until((screen) => screen.match(asking)?.[0] !== before, 30_000, "answered")
  }, 120_000)

  it("one y lets one edit call settle the turn", async () => {
    const started = await start({
      approve: "ask",
      replay: replayCells([
        `const result = await ctx.call("edit", {path:"math.js",oldString:"a - b",newString:"a + b"}); console.log(result); if (result.ok !== false) ctx.done("Edit request settled.");`
      ])
    })
    const { tui, cwd, sessions } = started
    await tui.type("Fix the addition function.")
    await tui.press(key.enter)
    const shown = await tui.until((screen) => asking.test(screen), 60_000, "edit approval")
    expect(shown.match(asking)![0]).toMatch(/^\? edit math\.js/)
    await new Promise((resolve) => setTimeout(resolve, Approvals.armMs + 100))
    await tui.press("y")
    // A second request would hold the turn open, so the answer never persists.
    await successfulAnswer(started, "Edit request settled.", 30_000)
    expect(readFileSync(join(cwd, "math.js"), "utf8")).toContain("a + b")
    const folder = sessionFolder(sessions)
    const file = join(folder, readdirSync(folder).find((name) => name.endsWith(".jsonl"))!)
    const edits = Session.load(file).filter((record) =>
      record.type === "event" && record.event._tag === "cell-call-settled" && record.event.flowName === "edit"
    )
    expect(edits).toHaveLength(1)
  }, 120_000)

  it("keeps chat usable while a request waits, and esc drops it", async () => {
    const { tui } = await start({ approve: "ask" })
    await tui.type(prompt)
    await tui.press(key.enter)
    await tui.until((screen) => asking.test(screen), 60_000, "first approval")
    await tui.type("later")
    await tui.press("\x1b\r")
    await tui.until((screen) => screen.includes("Follow-up: later"), 5_000, "queued")
    // The first `a` after sending is text, even though the approval waited
    // long enough to arm before the editor was cleared.
    await tui.type("and also")
    const typed = await tui.until((screen) => /┃\s+and also/.test(screen), 5_000, "next draft")
    expect(typed).toContain("? run")
    expect(typed).not.toMatch(asking)
    await tui.press(key.escape)
    await tui.until((screen) => !asking.test(screen) && idle(screen), 5_000, "dropped approval")
  }, 120_000)

  it("print mode never hangs: it runs every call by default and denies when told", () => {
    const run = (approve: string | undefined, args: ReadonlyArray<string> = []) => {
      const cwd = repository()
      const originalMath = readFileSync(join(cwd, "math.js"), "utf8")
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        SMITHERS_TUI_REPLAY: fixture,
        // Print mode checks final output and real edits. Compress only the recorded pauses:
        // a denied call repeats the last reply until the full 40-frame budget is exhausted.
        SMITHERS_TUI_REPLAY_SPEED: "10000",
        SMITHERS_TUI_SESSION_DIR: mkdtempSync(join(tmpdir(), "tui-sessions-"))
      }
      if (approve !== undefined) env.SMITHERS_TUI_APPROVE = approve
      const started = Date.now()
      const result = spawnSync("bun", [join(app, "src", "main.tsx"), cwd, "-p", prompt, ...args], {
        env,
        encoding: "utf8",
        timeout: 150_000
      })
      return { ...result, ms: Date.now() - started, originalMath, math: readFileSync(join(cwd, "math.js"), "utf8") }
    }
    const allowed = run(undefined)
    expect(allowed.signal).toBeNull()
    expect(allowed.status).toBe(0)
    expect(allowed.stdout).toContain("Fixed")
    expect(allowed.stderr).toBe("")
    expect(allowed.math).toContain("a + b")
    const denied = run(undefined, ["--approve", "deny"])
    expect(denied.signal).toBeNull()
    expect(denied.status).toBe(0)
    expect(denied.stdout).toBe(
      "The frame budget of 40 is exhausted. The run stops here; the last transition was a request to continue.\n"
    )
    expect(denied.stdout).not.toMatch(/fixed/i)
    expect(denied.stderr).toBe(
      "denied bash; SMITHERS_TUI_APPROVE=all allows\ndenied edit; SMITHERS_TUI_APPROVE=all allows\n"
    )
    expect(denied.math).toBe(denied.originalMath)
    const refused = run("ask")
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain("SMITHERS_TUI_APPROVE=ask needs the interactive TUI")
    expect(refused.ms).toBeLessThan(10_000)
  }, 400_000)
})
