/**
 * The seam between VibeLang and the durable engine, driven end to end: real
 * `.vibe` source, the published `vibelang/register` loader, a fresh Node
 * process per run, and one SQLite store the runs share.
 *
 * A plan identifies a callback by its source, and for a `.vibe` flow that is
 * the JavaScript VibeLang emitted. A compiler upgrade can therefore re-key a
 * flow nobody edited, and strand its unfinished runs. These cases pin what must
 * survive that and what must be refused.
 *
 * Offline and deterministic: actions only compute. By default the toolchain is
 * this workspace's. To test an upgrade, install a release in a directory of its
 * own, at the versions `src/internal/VibeBundler.ts` advertises, and list it:
 *
 *   SMITHERS_VIBELANG_SEAM=/path/a:/path/b       supported pairs; every ordered pair is crashed and resumed
 *   SMITHERS_VIBELANG_SEAM_REFUSED=/path/c       a VibeLang that must fail closed on this syntax
 */
import { afterAll, describe, expect, it } from "@effect/vitest"
import { build } from "esbuild"
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import vibelang from "vibelang-unplugin/esbuild"

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const fixture = join(packageRoot, "test", "fixtures", "vibe-seam")
const root = realpathSync(mkdtempSync(join(tmpdir(), "flows-vibelang-seam-")))
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

/** Where a project's packages come from: this workspace, or a directory with its own `node_modules`. */
interface Toolchain {
  readonly name: string
  readonly modules: string
  readonly conditions: ReadonlyArray<string>
}

const workspace: Toolchain = {
  name: "workspace",
  modules: join(packageRoot, "node_modules"),
  conditions: ["--conditions", "development", "--conditions", "vibelang-source"]
}
const installed = (variable: string): ReadonlyArray<Toolchain> =>
  (process.env[variable] ?? "").split(delimiter).filter(Boolean).map((directory) => ({
    name: basename(directory),
    modules: join(directory, "node_modules"),
    conditions: []
  }))
const supported = [workspace, ...installed("SMITHERS_VIBELANG_SEAM")]
const refused = installed("SMITHERS_VIBELANG_SEAM_REFUSED")

let projects = 0

/** A project holding the fixture, after `edit`, that resolves its packages from `toolchain`. */
const project = (toolchain: Toolchain, edit: (source: string) => string = (source) => source): string => {
  const directory = join(root, `project-${projects++}`)
  mkdirSync(directory)
  // By name: a type-check leaves generated declarations beside the fixture's own files.
  for (const name of ["host.ts", "ledger.ts", "tsconfig.json"]) copyFileSync(join(fixture, name), join(directory, name))
  const source = readFileSync(join(fixture, "flow.vibe"), "utf8")
  writeFileSync(join(directory, "flow.vibe"), edit(source))
  writeFileSync(join(directory, "package.json"), "{\"private\":true,\"type\":\"module\"}\n")
  const modules = join(directory, "node_modules")
  mkdirSync(join(modules, "@smthrs"), { recursive: true })
  mkdirSync(join(modules, "@types"))
  for (
    const name of [
      "effect",
      "vibelang",
      "vibelang-runtime",
      "@types/node",
      "@smthrs/crypto",
      "@smthrs/flows",
      "@smthrs/platform-node"
    ]
  ) {
    const target = toolchain === workspace && name === "@smthrs/platform-node"
      ? packageRoot
      : join(toolchain.modules, name)
    if (existsSync(target)) symlinkSync(realpathSync(target), join(modules, name), "junction")
  }
  return directory
}

/** Replaces exactly one occurrence, so an edit that stops matching the fixture fails the test instead of no-opping. */
const replace = (from: string, to: string) => (source: string): string => {
  expect(source.split(from)).toHaveLength(2)
  return source.replace(from, () => to)
}

let stores = 0
/** An empty store: the SQLite file and the ledger of action bodies that ran. */
const store = (): string => {
  const directory = join(root, `store-${stores++}`)
  mkdirSync(directory)
  return directory
}
const ledger = (directory: string): ReadonlyArray<string> =>
  existsSync(join(directory, "ledger"))
    ? readFileSync(join(directory, "ledger"), "utf8").trim().split("\n")
    : []

interface Run {
  readonly signal: NodeJS.Signals | null
  readonly stderr: string
  /** The host's JSON line; absent when it crashed or never loaded. */
  readonly result: Record<string, unknown> | undefined
}

const order = { sku: "ok", quantity: 6 }
const receipt = "RECEIPT/OK:42"

/** One fresh process running `entry` (the host, unless a bundle is named) over `directory`. */
const run = (
  toolchain: Toolchain,
  cwd: string,
  directory: string,
  options: {
    readonly payload?: unknown
    readonly env?: Record<string, string>
    readonly entry?: string
  } = {}
): Run => {
  const child = spawnSync(
    process.execPath,
    [
      "--no-warnings",
      ...toolchain.conditions,
      "--import",
      "vibelang/register",
      options.entry ?? "host.ts",
      directory,
      "seam-1",
      JSON.stringify(options.payload ?? order)
    ],
    {
      cwd,
      encoding: "utf8",
      timeout: 90_000,
      env: { ...process.env, SEAM_LEDGER: join(directory, "ledger"), ...options.env }
    }
  )
  const line = child.stdout.trim().split("\n").at(-1)
  return {
    signal: child.signal,
    stderr: child.stderr,
    result: line === undefined || line === "" ? undefined : JSON.parse(line) as Record<string, unknown>
  }
}

/** Runs until step two starts, then dies the way a killed host does. */
const crash = (toolchain: Toolchain, cwd: string, directory: string, entry?: string): void => {
  const crashed = run(toolchain, cwd, directory, {
    env: { SEAM_CRASH: "reserve" },
    ...(entry === undefined ? {} : { entry })
  })
  expect(crashed.signal, crashed.stderr).toBe("SIGKILL")
  expect(ledger(directory)).toEqual(["price", "reserve"])
}

describe.each(supported)("a .vibe flow on the durable engine ($name)", (toolchain) => {
  it("gives the same result, effects and callback identities in every fresh process and store", () => {
    const observed = Array.from({ length: 5 }, () => {
      const directory = store()
      const { result, stderr } = run(toolchain, project(toolchain), directory)
      expect(result, stderr).toMatchObject({ value: receipt })
      return JSON.stringify({ result, ledger: ledger(directory) })
    })
    expect(new Set(observed).size).toBe(1)
    expect(observed[0]).toContain("\"ledger\":[\"price\",\"reserve\"]")
  }, 300_000)

  it("answers a settled execution from the store, and refuses it other input", () => {
    const directory = store()
    const cwd = project(toolchain)
    expect(run(toolchain, cwd, directory).result).toMatchObject({ value: receipt })
    expect(run(toolchain, cwd, directory).result).toMatchObject({ value: receipt })
    expect(run(toolchain, cwd, directory, { payload: { ...order, quantity: 7 } }).result)
      .toMatchObject({ code: "execution_identity_conflict" })
    expect(ledger(directory)).toEqual(["price", "reserve"])
  }, 120_000)

  it("carries a VibeLang schema error to the caller typed, and runs nothing after it", () => {
    const directory = store()
    expect(run(toolchain, project(toolchain), directory, { payload: { ...order, sku: "gone" } }).result)
      .toMatchObject({ tag: "OutOfStock", sku: "gone" })
    expect(ledger(directory)).toEqual(["price"])
  }, 60_000)

  it("refuses a payload of the wrong type before any action runs", () => {
    const directory = store()
    expect(run(toolchain, project(toolchain), directory, { payload: { ...order, quantity: "6" } }).result)
      .toMatchObject({ tag: "SchemaError", message: expect.stringContaining("[\"quantity\"]") })
    expect(ledger(directory)).toEqual([])
  }, 60_000)

  it("refuses an action result of the wrong type before the next action reads it", () => {
    const directory = store()
    const { result, stderr } = run(toolchain, project(toolchain), directory, { env: { SEAM_CORRUPT: "1" } })
    expect(result, stderr).not.toHaveProperty("value")
    expect(JSON.stringify(result)).toContain("total")
    expect(ledger(directory)).toEqual(["price"])
  }, 60_000)

  it("refuses to load a flow whose error channel is not a schema", () => {
    const directory = store()
    const cwd = project(
      toolchain,
      replace("export schema error OutOfStock { sku: Schema.String }", "export error OutOfStock { sku: string }")
    )
    const { result, stderr } = run(toolchain, cwd, directory)
    expect(result).toBeUndefined()
    expect(stderr).toContain("ERR_VIBELANG_COMPILE")
    expect(stderr).toMatch(/flow\.vibe:\d+:\d+ - error TS2740/)
    expect(existsSync(join(directory, "engine.sqlite"))).toBe(false)
  }, 60_000)

  it("resumes after an edit elsewhere in the file renumbers the compiler's temporaries", () => {
    const directory = store()
    crash(toolchain, project(toolchain), directory)
    const edited = project(
      toolchain,
      replace(
        "/** The two callbacks",
        "export const unrelated = (value: string) => value |> String(%).trim() |> String(%).length\n\n" +
          "/** The two callbacks"
      )
    )
    const { result, stderr } = run(toolchain, edited, directory)
    expect(result, stderr).toMatchObject({ value: receipt })
    // Step one replayed from the store; only the interrupted step ran again.
    expect(ledger(directory)).toEqual(["price", "reserve", "reserve"])
  }, 120_000)

  it("refuses to resume when a callback itself changed, and runs no step", () => {
    const directory = store()
    crash(toolchain, project(toolchain), directory)
    const edited = project(toolchain, replace("`receipt/${receipt}`", "`invoice/${receipt}`"))
    expect(run(toolchain, edited, directory).result).toMatchObject({ code: "plan_changed" })
    expect(ledger(directory)).toEqual(["price", "reserve"])
  }, 120_000)
})

describe("a .vibe flow whose host starts loading it another way", () => {
  // esbuild drops the parentheses VibeLang writes around a `|>` in return position, and a callback's shape keeps
  // them. So the two builds disagree about `shout`, though not about `label`, and the engine must refuse the run:
  // the safe answer, never a repeated step. If either side stops moving the parentheses, expect a resume here.
  it("refuses to move a run from the loader to an esbuild bundle, but resumes bundle to bundle", async () => {
    const cwd = project(workspace)
    const entry = "host.bundle.mjs"
    await build({
      absWorkingDir: cwd,
      entryPoints: ["host.ts"],
      outfile: entry,
      bundle: true,
      format: "esm",
      platform: "node",
      packages: "external",
      logLevel: "silent",
      plugins: [vibelang()]
    })

    const moved = store()
    crash(workspace, cwd, moved)
    const loaded = run(workspace, cwd, store()).result?.callbacks
    const refusal = run(workspace, cwd, moved, { entry })
    expect(refusal.result, refusal.stderr).toMatchObject({ code: "plan_changed" })
    expect(ledger(moved)).toEqual(["price", "reserve"])
    expect(refusal.result?.callbacks).toMatchObject({ label: (loaded as { readonly label: string }).label })
    expect(refusal.result?.callbacks).not.toMatchObject({ shout: (loaded as { readonly shout: string }).shout })

    const kept = store()
    crash(workspace, cwd, kept, entry)
    expect(run(workspace, cwd, kept, { entry }).result).toMatchObject({ value: receipt })
    expect(ledger(kept)).toEqual(["price", "reserve", "reserve"])
  }, 180_000)
})

const upgrades = supported.flatMap((from) => supported.filter((to) => to !== from).map((to) => ({ from, to })))

describe.skipIf(upgrades.length === 0)("a run that outlives its VibeLang version", () => {
  it.each(upgrades)("crashes under $from.name and resumes under $to.name", ({ from, to }) => {
    const directory = store()
    crash(from, project(from), directory)
    const { result, stderr } = run(to, project(to), directory)
    expect(result, stderr).toMatchObject({ value: receipt })
    expect(ledger(directory)).toEqual(["price", "reserve", "reserve"])
  }, 120_000)
})

describe.skipIf(refused.length === 0)("a VibeLang that does not speak this syntax", () => {
  it.each(refused)("$name fails closed, with the code the CLI explains, before a store exists", (toolchain) => {
    const directory = store()
    const { result, stderr } = run(toolchain, project(toolchain), directory)
    expect(result).toBeUndefined()
    // `smthrs` turns this code into a sentence (packages/smithers/src/internal/Failure.ts, sourceLoadingSentence).
    expect(stderr).toContain("ERR_VIBELANG_COMPILE")
    expect(stderr).toContain("flow.vibe")
    expect(existsSync(join(directory, "engine.sqlite"))).toBe(false)
    expect(ledger(directory)).toEqual([])
  }, 60_000)
})
