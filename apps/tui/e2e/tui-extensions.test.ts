import { describe, expect, it } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Session from "../src/session.ts"
import { bunCommand, drawn, key, Tui } from "./tmux.ts"
import { app, installTerminalHooks, openTerminal, repository, sessionFolder, start } from "./tui-fixture.ts"

installTerminalHooks()

describe("transcript scrolling", () => {
  /** An SGR mouse report: button code, 1-based column and row, press or release. */
  const mouse = (button: number, column: number, row: number, release = false) =>
    `\x1b[<${button};${column};${row}${release ? "m" : "M"}`
  const fill = async (tui: Tui) => {
    for (const block of ["b1", "b2", "b3"]) {
      await tui.type(`!seq -f '${block}-%g' 1 40`)
      await tui.press(key.enter)
      await tui.until((screen) => screen.includes(`${block}-40`), 10_000, `${block} output`)
    }
    expect(tui.screen()).not.toContain("b2-24")
  }

  it("scrolls up under the mouse wheel", async () => {
    const { tui } = await start()
    await fill(tui)
    for (let tick = 0; tick < 12; tick++) await tui.press(mouse(64, 20, 10))
    await tui.until((screen) => screen.includes("b2-24") && !screen.includes("b3-40"), 5_000, "scrolled transcript")
  }, 60_000)

  it("scrolls up while a selection is dragged above the transcript", async () => {
    const { tui } = await start()
    await fill(tui)
    // Press on a row of text, not the gap between blocks: the compact chrome (f236b603b7) moved every row.
    const from = tui.screen().split("\n").findIndex((line) => /\bb2-38\b/.test(line)) + 1
    expect(from).toBeGreaterThan(8)
    await tui.press(mouse(0, 5, from))
    await tui.press(mouse(32, 5, from - 6))
    await tui.press(mouse(32, 5, 1))
    await tui.until((screen) => screen.includes("$ seq -f 'b1-%g' 1 40"), 5_000, "autoscrolled transcript")
    await tui.press(mouse(0, 5, 1, true))
  }, 60_000)
})

describe("monitors", () => {
  for (const action of ["stop the shell watch", "/quit", "/new"]) {
    it(`${action} cancels an in-flight monitor shell`, async () => {
      const cwd = repository()
      const tui = await openTerminal({
        cwd,
        command: `${bunCommand} ${join(app, "e2e", "monitor-fixture.tsx")}`,
        env: { PATH: process.env.PATH!, HOME: process.env.HOME!, SMITHERS_TUI_SESSION_DIR: join(cwd, "sessions") }
      })
      let pid: number | undefined
      try {
        await tui.until(drawn, 20_000, "first draw")
        await tui.type("watch a slow shell")
        await tui.press(key.enter)
        await tui.until(() => existsSync(join(cwd, "monitor.pid")), 5_000, "monitor shell running")
        pid = Number(readFileSync(join(cwd, "monitor.pid"), "utf8").trim())
        await tui.type(action)
        await tui.press(key.enter)
        if (action === "/quit") await tui.waitForExit(5_000)
        else {await tui.until(
            () => {
              try {
                process.kill(-pid!, 0)
                return false
              } catch {
                return true
              }
            },
            5_000,
            "monitor shell stopped"
          )}
        expect(() => process.kill(-pid!, 0)).toThrow()
      } finally {
        if (pid !== undefined) {
          try {
            process.kill(-pid, "SIGKILL")
          } catch {}
        }
      }
    }, 30_000)
  }

  const update = "CI: Build failed on main."
  const watch = async (notable: boolean) => {
    const cwd = repository()
    const sessions = join(cwd, "sessions")
    const tui = await openTerminal({
      cwd,
      command: `${bunCommand} ${join(app, "e2e", "monitor-fixture.tsx")}`,
      env: {
        PATH: process.env.PATH!,
        HOME: process.env.HOME!,
        SMITHERS_TUI_SESSION_DIR: sessions,
        MONITOR_NOTABLE: notable ? "1" : "0"
      }
    })
    await tui.until(drawn, 20_000, "first draw")
    await tui.type("watch the build")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Watching the build."), 10_000, "acknowledgement")
    const log = join(cwd, "judged.log")
    const judged = () => {
      try {
        return readFileSync(log, "utf8").trim().split("\n").map((line) =>
          JSON.parse(line) as { verdict: boolean; done: boolean }
        )
      } catch {
        return []
      }
    }
    for (let attempt = 0; attempt < 200 && !judged().some((entry) => entry.done); attempt++) await Bun.sleep(50)
    expect(judged().some((entry) => entry.done)).toBe(true)
    const folder = sessionFolder(sessions)
    const file = join(folder, readdirSync(folder).find((name) => name.endsWith(".jsonl"))!)
    const updates = () => Session.load(file).filter((record) => record.type === "monitor-update")
    return { tui, judged, updates }
  }

  it("delivers a notable change as one toast and one chat row", async () => {
    const { tui, updates } = await watch(true)
    const screen = await tui.until((screen) => screen.includes(update), 10_000, "monitor update")
    // Once in the toast, once as the chat row.
    expect(screen.split(update).length - 1).toBe(2)
    await Bun.sleep(3_000)
    expect(updates()).toEqual([
      expect.objectContaining({ type: "monitor-update", id: "ci", text: "Build failed on main." })
    ])
    expect(tui.screen().split(update).length - 1).toBeLessThanOrEqual(2)
  }, 60_000)

  it("delivers nothing when Jev calls the change routine", async () => {
    const { tui, judged, updates } = await watch(false)
    // The monitors plugin shows the active monitor in the footer.
    await tui.until((screen) => screen.includes("◉ CI"), 5_000, "monitor status item")
    await Bun.sleep(3_000)
    expect(judged().every((entry) => !entry.verdict)).toBe(true)
    expect(tui.screen()).not.toContain("Build failed on main.")
    expect(updates()).toEqual([])
  }, 60_000)
})

describe("extensions", () => {
  const altZ = "\x1bz"
  it("production terminal reloads canonical flow labels and a newly created subtree", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tui-watch-production-"))
    const sessions = join(cwd, "sessions")
    const source = join(cwd, ".smithers", "flows", "review", "flow.ts")
    const canonical = (tag: string, label: string) =>
      `import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Schema } from "effect"
export default Flow.make("${tag}", {
  description: "${label}", capabilities: [],
  effects: { reads: [], writes: [], mode: "expected", onConflict: "serialize", tier: "sealed" },
  payload: {}, success: Schema.String,
  body: () => Node.succeed("ready")
})
`
    mkdirSync(join(cwd, ".smithers", "flows", "review"), { recursive: true })
    symlinkSync(join(app, "node_modules"), join(cwd, "node_modules"))
    let tui: Tui | undefined
    writeFileSync(source, canonical("review", "Review"))
    try {
      tui = await openTerminal({
        cwd,
        cols: 130,
        rows: 35,
        command: `${bunCommand} ${join(app, "src", "main.tsx")} ${cwd}`,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: cwd,
          XDG_CONFIG_HOME: cwd,
          SMITHERS_TUI_SESSION_DIR: sessions,
          SMITHERS_TUI_REPLAY: join(app, "test", "fixtures", "pong.jsonl")
        }
      })
      await tui.until(drawn, 25_000, "production first draw")
      await tui.type("/flows")
      await tui.press(key.enter)
      await tui.until((screen) => screen.includes("Review"), 5_000, "production flow description")
      writeFileSync(source, canonical("review", "Recheck"))
      expect(readFileSync(source, "utf8")).toContain("description: \"Recheck\"")
      await tui.until((screen) => screen.includes("Recheck"), 5_000, "production reloaded description")
      expect(tui.screen()).not.toContain("Review")
      const added = join(cwd, ".smithers", "flows", "ping", "flow.ts")
      mkdirSync(join(cwd, ".smithers", "flows", "ping"))
      writeFileSync(added, canonical("ping", "Ping"))
      expect(readFileSync(added, "utf8")).toContain("Flow.make(\"ping\"")
      await tui.until((screen) => screen.includes("ping"), 5_000, "production new subtree row")
      await tui.press(key.down)
      await tui.until((screen) => screen.includes("Recheck"), 5_000, "retained review description")
      expect(tui.screen()).toContain("Recheck")
      await tui.press(key.escape)
      // The composer is also visible behind the picker. Wait for the chat footer.
      const chat = await tui.until(
        (screen) => drawn(screen) && screen.includes("Ask Smithers") && !screen.includes("Recheck"),
        5_000,
        "chat after closing the flow picker"
      )
      expect(chat).toContain("Ask Smithers")
      expect(drawn(chat)).toBe(true)
      expect(chat).not.toContain("Recheck")
    } finally {
      await tui?.stop()
      rmSync(cwd, { recursive: true, force: true })
    }
  }, 60_000)

  /** The status line, where contributed status items follow the hints; it no longer carries token counts (559f9d8b27). */
  const statusLine = (screen: string) => screen.trimEnd().split("\n").at(-1) ?? ""

  /** A repository flow whose `metadata.tui` key requests a durable run of itself. */
  const reviewFlow = [
    "---",
    "description: Reviews the uncommitted change and returns a verdict.",
    "metadata:",
    "  tui:",
    "    keys:",
    "      - key: alt+z",
    "        label: Review",
    "        action: { kind: flow, flow: review }",
    "    status: true",
    "---",
    "Review the uncommitted change.",
    ""
  ].join("\n")

  /** A repository holding `reviewFlow`, read by the real registry. */
  const open = async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tui-extensions-"))
    mkdirSync(join(cwd, ".smithers", "flows", "review"), { recursive: true })
    const mdx = join(cwd, ".smithers", "flows", "review", "flow.mdx")
    writeFileSync(mdx, reviewFlow)
    const tui = await openTerminal({
      cwd,
      cols: 120,
      command: `${bunCommand} ${join(app, "e2e", "extensions-fixture.tsx")}`,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        SMITHERS_TUI_SESSION_DIR: mkdtempSync(join(tmpdir(), "tui-extensions-sessions-")),
        SMITHERS_WORKSPACE_JJ_EXPORT_BINARY: process.env.SMITHERS_WORKSPACE_JJ_EXPORT_BINARY ??
          join(process.env.HOME ?? "", "smithers", "target", "release", "smithers-jj-export")
      }
    })
    await tui.until(drawn, 20_000, "first draw")
    return { tui, mdx }
  }

  it(
    "a metadata.tui key requests one host card that settles with the run; chat stays usable",
    async () => {
      const { tui } = await open()
      await tui.until((screen) => screen.includes("alt+z Review"), 10_000, "contributed key hint")
      await tui.press(altZ)
      // One line in the chat, rewritten in place; the card says it, so no toast repeats it.
      await tui.until((screen) => /[◐◓◑◒] review · \d+m?s/.test(screen), 5_000, "running card")
      await tui.until((screen) => statusLine(screen).includes("◌ review"), 5_000, "status item")
      // Chat answers while the run is unresolved.
      await tui.type("hello")
      await tui.press(key.enter)
      await tui.until((screen) => screen.includes("Still here."), 5_000, "chat answered while the run runs")
      expect(tui.screen()).not.toContain("review · running")
      await tui.type("finish")
      await tui.press(key.enter)
      await tui.until((screen) => /✓ review · \d+m?s → Approved\./.test(screen), 5_000, "settled")
      await tui.until((screen) => statusLine(screen).includes("✓ review"), 5_000, "settled status item")
      expect(tui.screen()).not.toContain("review · done")
    },
    60_000
  )

  it("a cell's card and status item show in place, and a row action runs from its view", async () => {
    const { tui } = await open()
    await tui.type("plan release")
    await tui.press(key.enter)
    await tui.until(
      (screen) => screen.includes("Release plan · Two steps left.") && screen.includes("✓ Changelog"),
      5_000,
      "card"
    )
    await tui.until((screen) => screen.includes("CI ✓"), 5_000, "status item")
    await tui.click("Release plan")
    await tui.until((screen) => screen.includes("3 ▸ Publish"), 5_000, "card view")
    await tui.press(key.down)
    await tui.press(key.down)
    await tui.until((screen) => screen.includes("a Publish"), 5_000, "the row's action")
    expect(statusLine(tui.screen())).not.toContain("review")
    await tui.type("a")
    // The view stays open; the requested run shows in the status line, and its card in the chat (fda9ee5bd8).
    await tui.until((screen) => statusLine(screen).includes("◌ review"), 5_000, "row action requested the flow")
    await tui.press(key.escape)
    await tui.until((screen) => /[◐◓◑◒] review ·/.test(screen), 5_000, "the run's chat card")
  }, 60_000)

  it("tab focuses the newest card from an empty composer and enter opens its view", async () => {
    const { tui } = await open()
    await tui.type("plan release")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("Release plan · Two steps left."), 5_000, "card")
    await tui.press(key.tab)
    await tui.until((screen) => screen.includes("enter Open") && screen.includes("esc Composer"), 5_000, "card focused")
    await tui.press(key.enter)
    await tui.until((screen) => screen.includes("3 ▸ Publish") && screen.includes("esc Chat"), 5_000, "card view")
    await tui.press(key.escape)
    await tui.until((screen) => screen.includes("ctrl+k Search"), 5_000, "back in chat")
    await tui.press(key.tab)
    await tui.until((screen) => screen.includes("enter Open"), 5_000, "focused again")
    await tui.press(key.escape)
    await tui.until(
      (screen) => screen.includes("ctrl+k Search") && !screen.includes("enter Open"),
      5_000,
      "composer again"
    )
  }, 60_000)

  it("a metadata.tui key on a markdown flow starts a real durable run that settles", async () => {
    // The real Flows.Port: registry discovery, the control plane's plan, approval, launch and watch.
    const cwd = mkdtempSync(join(tmpdir(), "tui-extensions-real-"))
    mkdirSync(join(cwd, ".smithers", "flows", "ping"), { recursive: true })
    writeFileSync(
      join(cwd, ".smithers", "flows", "ping", "flow.mdx"),
      [
        "---",
        "description: Answers Pong.",
        "model: openai:gpt-6-sol",
        "metadata:",
        "  tui:",
        "    keys:",
        "      - key: alt+p",
        "        label: Ping",
        "        action: { kind: flow, flow: ping }",
        "    status: true",
        "---",
        "Answer Pong.",
        ""
      ].join("\n")
    )
    const tui = await openTerminal({
      cwd,
      cols: 120,
      command: `${bunCommand} ${join(app, "e2e", "real-flows-fixture.tsx")}`,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        SMITHERS_TUI_SESSION_DIR: mkdtempSync(join(tmpdir(), "tui-extensions-sessions-")),
        SMITHERS_WORKSPACE_JJ_EXPORT_BINARY: process.env.SMITHERS_WORKSPACE_JJ_EXPORT_BINARY ??
          join(process.env.HOME ?? "", "smithers", "target", "release", "smithers-jj-export")
      }
    })
    await tui.until(drawn, 20_000, "first draw")
    await tui.until((screen) => screen.includes("alt+p Ping"), 20_000, "contributed key hint")
    await tui.press("\x1bp")
    await tui.until((screen) => /[◐◓◑◒] ping · \d+m?s/.test(screen), 20_000, "running card")
    await tui.until(
      (screen) => /✓ ping · \d+m?s/.test(screen) && statusLine(screen).includes("✓ ping"),
      90_000,
      "settled from the real run"
    )
  }, 150_000)

  it("hot-reloads an edited flow.mdx and lists a colliding key as a problem", async () => {
    const { tui, mdx } = await open()
    await tui.until((screen) => screen.includes("alt+z Review"), 10_000, "contributed key hint")
    writeFileSync(mdx, readFileSync(mdx, "utf8").replace("label: Review", "label: Recheck"))
    await tui.until((screen) => screen.includes("alt+z Recheck"), 5_000, "reloaded label")
    writeFileSync(mdx, readFileSync(mdx, "utf8").replace("key: alt+z", "key: ctrl+c"))
    await tui.until((screen) => screen.includes("✗ 1 extension"), 5_000, "problem status item")
    expect(tui.screen()).not.toContain("Recheck")
    await tui.click("✗ 1 extension")
    await tui.until((screen) => screen.includes("review: ctrl+c is the built-in Clear key"), 5_000, "problem view")
  }, 60_000)
})
