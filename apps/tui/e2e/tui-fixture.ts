/**
 * The TUI in a real PTY, driven through tmux: keys in, screen out.
 *
 * Model turns use offline replay seats. Historical traces exercise projections;
 * successful coding cases use current-protocol cells that execute real flows.
 */
import { afterEach, beforeEach, expect } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as Session from "../src/session.ts"
import { bunCommand, drawn, key, Tui } from "./tmux.ts"

/** What the screen says when the disk refuses a session record (`Failures` registry). */
export const unsavedSentence = "The conversation is not being saved; check the disk."

export const app = resolve(import.meta.dir, "..")
export const fixture = join(app, "test", "fixtures", "fix-add.jsonl")
/** Drawn, with no turn running. */
export const idle = (screen: string) =>
  drawn(screen) && !screen.includes("esc Interrupt") && !/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] \d/.test(screen)

/**
 * The one session folder under a session root. The root also holds the
 * process-wide `tui.log` diagnostic file, so the first entry is not always it.
 */
export const sessionFolder = (root: string): string => {
  const folders = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  expect(folders).toHaveLength(1)
  return join(root, folders[0]!.name)
}

// Every suite installs hooks in its own Bun test file. A restart can open
// several terminals in one test. Tui.stop is idempotent for earlier sessions.
const terminals = new Set<Tui>()
export const openTerminal = async (options: Parameters<typeof Tui.start>[0]): Promise<Tui> => {
  const terminal = await Tui.start(options)
  terminals.add(terminal)
  return terminal
}

export const installTerminalHooks = (): void => {
  let previousSessionDirectory: string | undefined
  beforeEach(() => {
    previousSessionDirectory = process.env.SMITHERS_TUI_SESSION_DIR
  })
  afterEach(() => {
    if (previousSessionDirectory === undefined) delete process.env.SMITHERS_TUI_SESSION_DIR
    else process.env.SMITHERS_TUI_SESSION_DIR = previousSessionDirectory
  })

  afterEach(async () => {
    for (const terminal of terminals) await terminal.stop()
    terminals.clear()
  })
}

/**
 * A scratch repository whose `node check.mjs` fails until `add` adds. With
 * `git`, it is committed, so shell calls are captured and can be undone.
 */
export const repository = (options: { readonly git?: boolean } = {}) => {
  const directory = mkdtempSync(join(tmpdir(), "tui-repo-"))
  writeFileSync(join(directory, "math.js"), "export const add = (a, b) => a - b\n")
  writeFileSync(
    join(directory, "check.mjs"),
    "import { add } from \"./math.js\"\nif (add(2, 3) !== 5) { console.error(\"add is wrong\"); process.exit(1) }\nconsole.log(\"ok\")\n"
  )
  if (options.git === true) {
    writeFileSync(join(directory, "package.json"), "{\"type\":\"module\"}\n")
    writeFileSync(join(directory, ".gitignore"), "node_modules\n.flows\n.smithers\n")
    for (
      const command of [["init", "-q"], ["add", "-A"], [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "-m",
        "init"
      ]]
    ) {
      if (spawnSync("git", command, { cwd: directory }).status !== 0) throw new Error(`git ${command[0]} failed`)
    }
  }
  return directory
}

export const start = async (
  options: {
    readonly holdMs?: number
    readonly args?: string
    readonly cwd?: string
    readonly sessions?: string
    readonly home?: string
    readonly editor?: string
    readonly shellInit?: string
    readonly replay?: string
    readonly cols?: number
    readonly rows?: number
    /** Unset runs the default (every call unasked); approval cases opt in. */
    readonly approve?: "ask" | "all" | "deny"
  } = {}
) => {
  const cwd = options.cwd ?? repository()
  const sessions = options.sessions ?? mkdtempSync(join(tmpdir(), "tui-sessions-"))
  const tui = await openTerminal({
    cwd,
    cols: options.cols,
    rows: options.rows,
    command: `${bunCommand} ${join(app, "src", "main.tsx")} ${cwd} ${options.args ?? ""}`,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: options.home ?? process.env.HOME ?? "",
      SMITHERS_TUI_REPLAY: options.replay ?? fixture,
      SMITHERS_TUI_REPLAY_HOLD_MS: String(options.holdMs ?? 0),
      SMITHERS_TUI_REPLAY_SPEED: "20",
      SMITHERS_TUI_SESSION_DIR: sessions,
      ...(options.editor === undefined ? {} : { VISUAL: options.editor, EDITOR: options.editor }),
      ...(options.shellInit === undefined ? {} : { ENV: options.shellInit }),
      ...(options.approve === undefined ? {} : { SMITHERS_TUI_APPROVE: options.approve })
    }
  })
  await tui.until(drawn, 20_000, "first draw")
  return { tui, cwd, sessions }
}

export const replayCells = (cells: ReadonlyArray<string>): string => {
  const replay = join(mkdtempSync(join(tmpdir(), "tui-cell-replay-")), "turn.jsonl")
  writeFileSync(
    replay,
    cells.flatMap((cell) => [
      { at: 0, event: { _tag: "model-requested" } },
      { at: 0, event: { _tag: "model-delta", delta: { type: "text-start", id: "cell" } } },
      {
        at: 0,
        event: { _tag: "model-delta", delta: { type: "text-delta", id: "cell", text: `\`\`\`cell\n${cell}\n\`\`\`` } }
      },
      { at: 0, event: { _tag: "model-delta", delta: { type: "text-end", id: "cell" } } },
      { at: 0, event: { _tag: "model-settled", message: { stopReason: "stop" } } }
    ]).map((record) => JSON.stringify(record)).join("\n")
  )
  return replay
}

/** Keep completion separate from effects so its claims have recorded evidence. */
export const codingReplay = (): string =>
  replayCells([
    `const files = await ctx.call("ls", { path: ".", limit: 100 });
const check = await ctx.call("read", { path: "check.mjs" });
const manifest = await ctx.call("read", { path: "package.json" });
const failed = await ctx.call("bash", { mode: "hermetic", command: "node check.mjs", reads: ["."], writes: [], cwd: "." });
if (failed.exitCode !== 1) throw new Error("Expected the initial check to fail");
console.log(JSON.stringify({ files, check, manifest, failed }));`,
    `const math = await ctx.call("read", { path: "math.js" }); console.log(math.content);`,
    `await ctx.call("edit", { path: "math.js", oldString: "a - b", newString: "a + b" });
const checked = await ctx.call("bash", { mode: "hermetic", command: "node check.mjs", reads: ["."], writes: [], cwd: "." });
if (checked.exitCode !== 0 || checked.stdout.trim() !== "ok") throw new Error("Check failed");
console.log(checked.stdout);`,
    `ctx.done("Fixed math.js; node check.mjs prints ok.");`
  ])

/** Visible cell source is never evidence that a turn completed successfully. */
export const successfulAnswer = async (
  started: Awaited<ReturnType<typeof start>>,
  expected = "Fixed",
  timeoutMs = 120_000,
  after = 0
) => {
  const outcome = () => {
    const folders = readdirSync(started.sessions, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    if (folders.length !== 1) return undefined
    const folder = join(started.sessions, folders[0]!.name)
    const journal = readdirSync(folder).find((name) => name.endsWith(".jsonl"))
    if (journal === undefined) return undefined
    const file = join(folder, journal)
    const records = Session.load(file)
    const user = records.findLastIndex((record, index) => index >= after && record.type === "user")
    return user < 0 ? undefined : records.slice(user + 1).findLast((record) => record.type === "outcome")
  }
  await started.tui.until(() => outcome() !== undefined, timeoutMs, "persisted turn outcome")
  const receipt = outcome()
  expect(receipt).toMatchObject({ type: "outcome", outcome: { _tag: "done" } })
  expect(receipt?.type === "outcome" ? receipt.outcome.answer : undefined).toContain(expected)
  await started.tui.until(idle, 5_000, "completed turn UI")
  return receipt
}

const persistedReadCalls = (file: string) =>
  Session.load(file).filter((record) =>
    record.type === "event" && record.event._tag === "cell-call-settled" && record.event.flowName === "read"
  )

const persistedReadStarts = (file: string) =>
  Session.load(file).flatMap((record) =>
    record.type === "event" && record.event._tag === "cell-call-started" && record.event.call.flowName === "read"
      ? [record.event.call]
      : []
  )

const readTree = (starts: ReturnType<typeof persistedReadStarts>): string => {
  expect(starts.length).toBeGreaterThan(0)
  for (const call of starts) expect(call.effects.tier).toBe("sealed")
  const trees = starts.map((call) => call.epoch?.tree)
  expect(trees.every((tree) => typeof tree === "string" && tree.length > 0)).toBe(true)
  expect(new Set(trees).size).toBe(1)
  return trees[0]!
}

const expectSameReadKeyMaterial = (
  starts: ReturnType<typeof persistedReadStarts>,
  reference: ReturnType<typeof persistedReadStarts>[number]
) => {
  for (const call of starts) {
    expect(call).toMatchObject({
      input: reference.input,
      effects: reference.effects,
      capabilities: reference.capabilities,
      identity: { declaration: reference.identity.declaration, layers: reference.identity.layers }
    })
  }
}

const expectReadContent = (reads: ReturnType<typeof persistedReadCalls>, content: string) => {
  expect(reads.length).toBeGreaterThan(0)
  for (const read of reads) {
    expect(read).toMatchObject({
      type: "event",
      event: {
        _tag: "cell-call-settled",
        eventType: "flows.harness.cell-call-settled.v1",
        flowName: "read",
        result: { outcome: "success", value: { content } }
      }
    })
  }
}

export const readStatusSession = async () => {
  const cwd = repository()
  writeFileSync(join(cwd, "check-status.txt"), "2 checks passed")
  const replay = replayCells([
    `const status = await ctx.call("read", { path: "check-status.txt" }); ctx.done(status.content);`
  ])
  const started = await start({ cwd, replay })
  await started.tui.type("Read the current check status.")
  await started.tui.press(key.enter)
  await successfulAnswer(started, "2 checks passed", 20_000)
  const folder = sessionFolder(started.sessions)
  const file = join(folder, readdirSync(folder).find((name) => name.endsWith(".jsonl"))!)
  const initialReads = persistedReadCalls(file)
  const initialStarts = persistedReadStarts(file)
  expectReadContent(initialReads, "2 checks passed")
  const initialTree = readTree(initialStarts)
  return { started, file, initialReads, initialStarts, initialTree }
}

export const expectChangedThenUnchangedRead = async (session: Awaited<ReturnType<typeof readStatusSession>>) => {
  const { started, file, initialReads, initialStarts, initialTree } = session
  const beforeSecondPrompt = Session.load(file).length
  await started.tui.type("Read the current check status again.")
  await started.tui.press(key.enter)
  await successfulAnswer(started, "stop-monitor", 20_000, beforeSecondPrompt)
  const changedReads = persistedReadCalls(file)
  const changedStarts = persistedReadStarts(file)
  expectReadContent(changedReads.slice(initialReads.length), "stop-monitor")
  const secondTurnStarts = changedStarts.slice(initialStarts.length)
  expectSameReadKeyMaterial(secondTurnStarts, initialStarts[0]!)
  const changedTree = readTree(secondTurnStarts)
  expect(changedTree).not.toBe(initialTree)

  const beforeThirdPrompt = Session.load(file).length
  let thirdWaitSettled = false
  const thirdAnswer = successfulAnswer(started, "stop-monitor", 20_000, beforeThirdPrompt).finally(() => {
    thirdWaitSettled = true
  })
  await Bun.sleep(300)
  expect(thirdWaitSettled).toBe(false)
  await started.tui.type("Read the unchanged check status.")
  await started.tui.press(key.enter)
  await thirdAnswer
  expectReadContent(persistedReadCalls(file).slice(changedReads.length), "stop-monitor")
  const thirdTurnStarts = persistedReadStarts(file).slice(changedStarts.length)
  expectSameReadKeyMaterial(thirdTurnStarts, secondTurnStarts[0]!)
  expect(readTree(thirdTurnStarts)).toBe(changedTree)
}
