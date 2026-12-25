import { describe, expect, it } from "bun:test"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Session from "../src/session.ts"
import { bunCommand, drawn, key, Tui } from "./tmux.ts"
import { app, fixture, idle, installTerminalHooks, openTerminal, repository, start } from "./tui-fixture.ts"

installTerminalHooks()

describe("which-key", () => {
  /** The popup's title row: `Keys` on the left, `esc` on the right. */
  const popup = (screen: string) => /^\s*Keys\s+esc\s*$/m.test(screen)
  /** The draft: the composer's first non-empty row. */
  const composerLine = (screen: string) =>
    screen.split("\n").filter((line) => /^\s*┃/.test(line)).map((line) => line.replace(/^\s*┃/, "").trim()).find((
      line
    ) => line !== "")

  it("hints the context keys in the footer", async () => {
    const { tui } = await start()
    expect(tui.screen()).toContain("ctrl+k Search  ctrl+s Summary  ctrl+] Next tab  ? Keys")
    await tui.type("!")
    await tui.until((screen) => screen.includes("enter Run command  esc Cancel"), 5_000, "shell hints")
  }, 60_000)

  it("opens from the empty composer, dispatches a listed key, and closes", async () => {
    const { tui } = await start()
    await tui.press("?")
    const shown = await tui.until(popup, 5_000, "which-key popup")
    expect(shown).toMatch(/ctrl\+\]\/ctrl\+right\s+Next tab/)

    // A listed binding is a real dispatch: Ctrl+K opens the palette.
    await tui.press(key.ctrlK)
    await tui.until((screen) => !popup(screen) && screen.includes("Search"), 5_000, "palette from which-key")
    await tui.press(key.escape)
    // A lone ESC and a key read together are Alt+key; wait for the chat footer before the next key.
    await tui.until((screen) => screen.includes("ctrl+] Next tab  ? Keys"), 5_000, "palette closed")

    await tui.press("?")
    await tui.until(popup, 5_000, "which-key reopen")
    await tui.press(key.escape)
    await tui.until((screen) => !popup(screen), 5_000, "which-key close on esc")
    await tui.press("?")
    await tui.until(popup, 5_000, "which-key reopen")
    await tui.press("?")
    const closed = await tui.until((screen) => !popup(screen), 5_000, "which-key close on ?")
    expect(composerLine(closed)).not.toContain("?")
  }, 60_000)

  it.each([[60, 20], [40, 12]])(
    "scrolls complete help at %i by %i without dismissing the popup",
    async (cols, rows) => {
      const { tui } = await start({ cols, rows })
      await tui.press("?")
      await tui.until(popup, 5_000, "short which-key popup")
      let seen = tui.screen()
      for (let page = 0; page < 30; page++) {
        await tui.press("\x1b[6~")
        expect(popup(tui.screen())).toBe(true)
        seen += tui.screen()
      }
      expect(seen.replace(/\s+/g, " ")).toContain("Previous tab")
      expect(seen.replace(/\s+/g, " ")).toContain("Edit prompt")
      expect(seen).toContain("Send")
      for (let page = 0; page < 30; page++) await tui.press("\x1b[5~")
      expect(tui.screen()).toContain("Send")
      await tui.press(key.escape)
      await tui.until((screen) => !popup(screen), 5_000, "help dismissed")
    },
    60_000
  )

  it("keeps help navigable after resize at 80×24", async () => {
    const { tui } = await start({ cols: 60, rows: 20 })
    await tui.press("?")
    await tui.until(popup, 5_000, "help before resize")
    await tui.resize(80, 24)
    const resized = await tui.until(
      (screen) => popup(screen) && screen.split("\n").length === 24 && screen.includes("pgup/pgdn"),
      5_000,
      "help after resize"
    )
    expect(resized).toContain("Send")

    let seen = resized
    for (let page = 0; page < 30; page++) {
      await tui.press("\x1b[6~")
      expect(popup(tui.screen())).toBe(true)
      seen += tui.screen()
    }
    expect(seen.replace(/\s+/g, " ")).toContain("Previous tab")
    expect(seen.replace(/\s+/g, " ")).toContain("Edit prompt")
    await tui.press("\x1b[5~")
    expect(popup(tui.screen())).toBe(true)
    await tui.press(key.escape)
    await tui.until((screen) => !popup(screen), 5_000, "resized help dismissed")
  }, 60_000)

  it("keeps a message that starts with ?", async () => {
    const { tui } = await start()
    await tui.press("?")
    await tui.until(popup, 5_000, "which-key popup")
    await tui.type("why")
    const typed = await tui.until(
      (screen) => !popup(screen) && composerLine(screen)?.startsWith("?why") === true,
      5_000,
      "typed question"
    )
    expect(composerLine(typed)).toStartWith("?why")
    // Mid-draft, ? is text.
    await tui.type("?")
    await tui.until((screen) => composerLine(screen)?.startsWith("?why?") === true, 5_000, "literal ?")
  }, 60_000)
})

describe("completion", () => {
  it("moves through / commands with the arrows and runs the chosen one with enter", async () => {
    const { tui } = await start()
    await tui.type("/")
    await tui.until((screen) => screen.includes("/model"), 5_000, "command menu")
    await tui.type("conv")
    await tui.until((screen) => /\/conversation\s+Show the conversation file/.test(screen), 5_000, "filtered menu")
    await tui.press(key.enter)
    await tui.until((screen) => /exchanges · ↑0/.test(screen), 5_000, "session note")
  }, 60_000)

  /**
   * Two agents whose names share a prefix, so `/flow rev` offers both. `/thinking`
   * and its levels left in 39e43c0fe4 (#3385); `/flow` and `/model` complete arguments.
   */
  const withAgents = () => {
    const cwd = repository()
    cpSync(join(app, "examples", "custom-agent", ".smithers", "flows"), join(cwd, ".smithers", "flows"), {
      recursive: true
    })
    mkdirSync(join(cwd, ".smithers", "flows", "reviewer"))
    writeFileSync(
      join(cwd, ".smithers", "flows", "reviewer", "flow.mdx"),
      "---\ndescription: Names a reviewer for the change.\n---\n\nName a reviewer for the change.\n"
    )
    return cwd
  }
  const offered = (screen: string) => /\/flow review\s/.test(screen) && /\/flow reviewer\s/.test(screen)

  it("completes an argument: /flow rev, down, enter picks reviewer", async () => {
    const { tui } = await start({ cwd: withAgents() })
    await tui.type("/flow rev")
    await tui.until(offered, 20_000, "flows")
    await tui.press(key.down)
    await tui.press(key.enter)
    await tui.until((screen) => /reviewer: Names a reviewer for the change\./.test(screen), 20_000, "reviewer started")
  }, 60_000)

  it("down and enter in one burst pick the row down moved to", async () => {
    const { tui } = await start({ cwd: withAgents() })
    await tui.type("/flow rev")
    await tui.until((screen) => offered(screen) && /┃\s+\/flow rev/.test(screen), 20_000, "flows")
    await tui.press(key.down + key.enter)
    await tui.until((screen) => /reviewer: Names a reviewer for the change\./.test(screen), 20_000, "reviewer started")
  }, 60_000)

  it("inserts an @file mention with tab and leaves the draft unsent", async () => {
    const { tui } = await start()
    await tui.type("look at @chk")
    await tui.until((screen) => screen.includes("check.mjs"), 5_000, "file menu")
    await tui.press(key.tab)
    await tui.until((screen) => /┃\s+look at @check\.mjs/.test(screen), 5_000, "mention")
    await tui.type("please")
    await tui.until((screen) => screen.includes("@check.mjs please"), 5_000, "typing continues")
  }, 60_000)

  it("enter in the burst that finishes a command runs the whole command", async () => {
    const { tui } = await start()
    await tui.type("/summ")
    await tui.until((screen) => /┃\s+\/summ/.test(screen) && screen.includes("/summary"), 5_000, "menu")
    // The rest of the word and Enter arrive before the next render, as they do under load.
    await tui.press("ary" + key.enter)
    // Summary opens with the composer focused (#3682); its Ctrl+S goes back to Chat.
    await tui.until((screen) => screen.includes("ctrl+s Chat") && screen.includes("No turns yet"), 5_000, "summary")
  }, 60_000)

  it("esc closes the menu without clearing the draft", async () => {
    const { tui } = await start()
    await tui.type("/mod")
    await tui.until((screen) => screen.includes("Pick a model"), 5_000, "menu")
    await tui.press(key.escape)
    await tui.until((screen) => !screen.includes("Pick a model") && /┃\s+\/mod/.test(screen), 5_000, "closed menu")
  }, 60_000)
})

describe("search palette", () => {
  it("routes typeahead after Ctrl+L into the model filter and keeps the draft empty", async () => {
    const { tui } = await start()
    await tui.press("\x0c" + "replay-filter")
    await tui.until(
      (screen) => screen.includes("Select model") && screen.includes("replay-filter"),
      5_000,
      "model query"
    )
    await tui.press(key.escape)
    await tui.until((screen) => !screen.includes("Select model"), 5_000, "model picker closed")
    expect(tui.screen()).not.toContain("replay-filter")
  }, 60_000)

  for (const close of [key.ctrlC, key.ctrlK]) {
    it(`keeps typing after closing the palette in one burst (${JSON.stringify(close)})`, async () => {
      const { tui } = await start()
      await tui.press(key.ctrlK)
      await tui.until((screen) => screen.includes("Search") && screen.includes("/model"), 5_000, "palette")
      await tui.press(close + "keep-this-draft")
      await tui.until((screen) => /┃\s+keep-this-draft/.test(screen), 5_000, "complete draft")
    }, 60_000)
  }

  it("keeps typing after choosing a file in one burst", async () => {
    const { tui } = await start()
    await tui.press(key.ctrlK)
    await tui.type("check")
    await tui.until((screen) => screen.includes("check.mjs"), 5_000, "file row")
    await tui.press(key.enter + "keep-this-draft")
    await tui.until((screen) => /┃\s+@check\.mjs keep-this-draft/.test(screen), 5_000, "mention and complete draft")
  }, 60_000)

  it("ctrl+k opens Search without deleting the rest of the line", async () => {
    const { tui } = await start()
    await tui.type("look at ")
    await tui.press(key.ctrlA)
    await tui.press(key.ctrlK)
    await tui.until((screen) => screen.includes("Search") && screen.includes("/model"), 5_000, "palette")
    await tui.press(key.escape)
    await tui.until((screen) => !screen.includes("Pick a model") && /┃\s+look at/.test(screen), 5_000, "draft kept")
  }, 60_000)

  it("enter on a file inserts an @mention after the draft", async () => {
    const { tui } = await start()
    await tui.type("look at ")
    await tui.press(key.ctrlK)
    await tui.until((screen) => screen.includes("Search"), 5_000, "palette")
    await tui.type("check")
    await tui.until((screen) => screen.includes("check.mjs"), 5_000, "file row")
    await tui.press(key.enter)
    await tui.until((screen) => /┃\s+look at @check\.mjs/.test(screen), 5_000, "mention")
  }, 60_000)

  it("text: searches file text with rg and inserts @path:line", async () => {
    const { tui } = await start()
    await tui.press(key.ctrlK)
    await tui.until((screen) => screen.includes("Search"), 5_000, "palette")
    await tui.type("text:a - b")
    await tui.until((screen) => screen.includes("math.js:1"), 10_000, "rg hit")
    await tui.press(key.enter)
    await tui.until((screen) => /┃\s+@math\.js:1/.test(screen), 5_000, "line mention")
  }, 60_000)

  it("runs a command, and ? lists prefixes that switch the mode", async () => {
    const { tui } = await start()
    await tui.press(key.ctrlK)
    await tui.type("/conv")
    await tui.until((screen) => /\/conversation\s+Show the conversation file/.test(screen), 5_000, "command row")
    await tui.press(key.enter)
    await tui.until((screen) => /exchanges · ↑0/.test(screen), 5_000, "session note")
    await tui.press(key.ctrlK)
    await tui.type("?")
    await tui.until(
      (screen) => screen.includes("conversation:") && screen.includes("worker tabs"),
      5_000,
      "prefix list"
    )
    await tui.press(key.enter)
    await tui.type("summ")
    await tui.until((screen) => /\/summary\s+Review this conversation/.test(screen), 5_000, "typed after the prefix")
  }, 60_000)

  it("a picked command keeps the draft out of the way and out of history", async () => {
    const { tui } = await start()
    await tui.type("my precious draft")
    await tui.press(key.ctrlK)
    await tui.type("/conv")
    await tui.until((screen) => /\/conversation\s+Show the conversation file/.test(screen), 5_000, "command row")
    await tui.press(key.enter)
    await tui.until(
      (screen) => /exchanges · ↑0/.test(screen) && /┃\s+my precious draft/.test(screen),
      5_000,
      "draft kept"
    )
    await tui.press(key.ctrlK)
    await tui.type("/name")
    await tui.until((screen) => /\/name\s+<name>/.test(screen), 5_000, "name row")
    await tui.press(key.enter)
    await tui.until((screen) => /┃\s+\/name\s*$/m.test(screen), 5_000, "command in composer")
    await tui.type("kept")
    await tui.press(key.enter)
    await tui.until((screen) => /┃\s+my precious draft/.test(screen), 5_000, "draft restored")
  }, 60_000)

  for (const rows of [8, 12]) {
    it(`keeps search selection and count visible in a 40 by ${rows} terminal`, async () => {
      const cwd = repository()
      writeFileSync(join(cwd, "many.txt"), "small-needle\n".repeat(75))
      const { tui } = await start({ cwd, cols: 40, rows })
      await tui.press(key.ctrlK + "text:small-needle")
      await tui.until((screen) => screen.includes("many.txt:1"), 5_000, "search matches")
      await tui.press(key.down.repeat(30))
      const screen = await tui.until(
        (screen) => screen.includes("31/75") && screen.includes("many.txt:31"),
        5_000,
        "selected row and count"
      )
      expect(screen).toContain("text:small-needle")
      expect(screen).toContain("esc")
    }, 30_000)
  }

  it("text: says when one file reaches the global cap", async () => {
    const cwd = repository()
    writeFileSync(join(cwd, "many.txt"), "repeated\n".repeat(240))
    const { tui } = await start({ cwd })
    await tui.press(key.ctrlK)
    await tui.type("text:repeated")
    await tui.until((screen) => screen.includes("Search · first 200"), 10_000, "cap shown")
  }, 60_000)

  it("typing in the same burst as ctrl+k lands in the search, not the composer", async () => {
    const cwd = repository()
    for (let file = 0; file < 12; file++) {
      writeFileSync(join(cwd, `many${file}.txt`), Array.from({ length: 20 }, () => "repeated").join("\n") + "\n")
    }
    const { tui } = await start({ cwd })
    // One PTY write: every key arrives before the palette has drawn its input.
    await tui.press(`${key.ctrlK}text:repeated`)
    const screen = await tui.until((screen) => screen.includes("Search · first 200"), 10_000, "cap shown")
    expect(screen).not.toMatch(/┃\s+text:repeated/)
  }, 60_000)

  it("conversation: resumes a past conversation", async () => {
    const first = await start()
    await first.tui.type("!echo remembered-output")
    await first.tui.press(key.enter)
    await first.tui.until((screen) => screen.includes("remembered-output"))
    await first.tui.stop()
    const tui = await openTerminal({
      cwd: first.cwd,
      command: `${bunCommand} ${join(app, "src", "main.tsx")} ${first.cwd}`,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        SMITHERS_TUI_REPLAY: fixture,
        SMITHERS_TUI_SESSION_DIR: first.sessions,
        SMITHERS_TUI_APPROVE: "all"
      }
    })
    await tui.until(drawn, 20_000, "first draw")
    await tui.press(key.ctrlK)
    await tui.type("conversation:")
    await tui.until((screen) => /Search[\s\S]*_[0-9a-f]{8}-/.test(screen), 5_000, "session row")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Resumed") && screen.includes("remembered-output"), 5_000, "resumed")
  }, 90_000)
})

describe("timeline scrubber", () => {
  /** A real worker session: 20 frames, an edit pin, and the verdict. */
  const restored = (cols: number) => {
    const cwd = repository()
    const sessions = mkdtempSync(join(tmpdir(), "tui-sessions-"))
    process.env.SMITHERS_TUI_SESSION_DIR = sessions
    mkdirSync(Session.directory(cwd), { recursive: true })
    writeFileSync(
      join(Session.directory(cwd), "2026-09-23T20-05-36-811Z_timeline.jsonl"),
      readFileSync(join(app, "test", "fixtures", "timeline-worker.jsonl"))
    )
    return start({ cwd, sessions, args: "-c", cols })
  }

  // Since f236b603b7 (#3041) the timeline is one row over the view: Ctrl+T opens it at the live end.
  const opened = async (tui: Tui) => {
    await tui.until(
      (screen) => screen.includes("Implemented and verified") && drawn(screen),
      15_000,
      "restored session"
    )
    await tui.press("\x14")
    return tui.until((screen) => /◂Done\s+20\/20 ▸esc Back/.test(screen), 5_000, "timeline at the live end")
  }

  it("a milestone jumps the chat to its numbered step; a click and keys step, and esc follows live", async () => {
    const { tui } = await restored(120)
    await opened(tui)
    await tui.click("◂")
    await tui.until((screen) => /◂.*\s19\/20 ▸esc Back/.test(screen), 5_000, "a click steps back")
    await tui.press("\x1b[H")
    await tui.until((screen) => /◂Working\s+0\/20 ▸/.test(screen), 5_000, "first position")
    await tui.press("]")
    await tui.until(
      (screen) =>
        /◂patched approvals\.ts.*\s10\/20 ▸/.test(screen) &&
        /[▾⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] 10\s+patched approvals\.ts/.test(screen),
      5_000,
      "jumped to step 10"
    )
    await tui.press("\x1b[D")
    await tui.until((screen) => /\s9\/20 ▸/.test(screen), 5_000, "previous step")
    await tui.press("]")
    await tui.until((screen) => /◂patched approvals\.ts.*\s10\/20 ▸/.test(screen), 5_000, "next milestone")
    await tui.press(key.escape)
    await tui.until((screen) => !screen.includes("esc Back") && idle(screen), 5_000, "following live")
  }, 60_000)

  it("stays inside a narrow terminal", async () => {
    const { tui } = await restored(40)
    await opened(tui)
    await tui.press("\x1b[H]")
    const screen = await tui.until(
      (screen) => /◂patched approvals\.ts.*10\/20 ▸esc Back/.test(screen),
      5_000,
      "narrow timeline"
    )
    for (const line of screen.split("\n")) expect([...line.trimEnd()].length).toBeLessThanOrEqual(40)
  }, 60_000)
})

describe("new session", () => {
  it("starts with no filter, queued follow-up or form left from the last session", async () => {
    const { tui } = await start()
    await tui.type("!echo alpha-row")
    await tui.press(key.enter)
    await tui.until(
      (screen) => screen.includes("alpha-row") && screen.includes("exit 0") || /alpha-row[\s\S]*alpha-row/.test(screen),
      10_000,
      "shell row"
    )
    await tui.type("/grep no-such-text")
    await tui.press(key.enter)
    await tui.until((screen) => !screen.includes("alpha-row"), 5_000, "filtered away")
    await tui.type("/new")
    await tui.press(key.enter)
    await tui.type("!echo beta-row")
    await tui.press(key.enter)
    await tui.until((screen) => /beta-row[\s\S]*beta-row/.test(screen), 10_000, "new session shows its rows")
  }, 60_000)
})

describe("model dialog", () => {
  it("chooses the latest picker row and filter when keys arrive in one burst", async () => {
    // `/theme` left with the theme collection (2753d2e3d2, #3404); the chat filter is a picker that stays open.
    const { tui } = await start()
    await tui.type("/filter")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Filter chat") && /●\s+Messages/.test(screen), 5_000, "filter picker")
    await tui.press(key.down + key.enter)
    await tui.until(
      (screen) => screen.includes("filtered") && /^\s+Messages\s*$/m.test(screen),
      5_000,
      "picked the row down moved to"
    )
    expect(tui.screen()).toMatch(/●\s+Shell/)
    await tui.press("shell" + key.down + key.enter)
    await tui.until(
      (screen) => /^\s+shell\s*$/m.test(screen) && /^\s+Shell\s*$/m.test(screen),
      5_000,
      "picked the filtered row"
    )
    expect(tui.screen()).not.toMatch(/●\s+Shell/)
  }, 60_000)

  it("filters as you type and picks with enter", async () => {
    const { tui } = await start()
    await tui.type("/model")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Select model"), 5_000, "dialog")
    await tui.type("zzzz-none")
    await tui.until((screen) => screen.includes("No model matches \"zzzz-none\""), 5_000, "empty filter")
    await tui.press(key.escape)
    await tui.until((screen) => !screen.includes("Select model"), 5_000, "closed dialog")
  }, 60_000)
})
