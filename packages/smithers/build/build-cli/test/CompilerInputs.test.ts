/**
 * The recorded compiler observations that decide whether stored TypeScript evidence still holds, over real
 * trees in a temporary directory. A wrong "unchanged" serves a stale module graph.
 */
import { execFileSync } from "node:child_process"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { type Input, record, unchanged } from "../src/internal/CompilerInputs.ts"
import { write as writeUnder } from "./helpers/WriteFile.ts"

type Kind = Input["kind"]
type Case = readonly [kind: Kind, name: string, path: string, act: () => Promise<unknown>]

let parent: string
let root: string
const at = (path: string) => NodePath.join(root, path)
const write = (path: string, text: string) => writeUnder(root, path, text)
const link = (target: string, path: string) => Fs.symlink(target, at(path))
const pipe = async (path: string) => execFileSync("mkfifo", [at(path)])
const directory = async (path: string) => {
  await Fs.rm(at(path), { force: true })
  await Fs.mkdir(at(path))
}
const holds = (inputs: ReadonlyArray<Input>) => unchanged(root, inputs)
const observed = (...observations: ReadonlyArray<readonly [Kind, string]>) => {
  const recorder = record(root)
  for (const [kind, path] of observations) recorder.observe(at(path), kind)
  return recorder.snapshot()
}

beforeEach(async () => {
  parent = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-inputs-")))
  root = NodePath.join(parent, "workspace")
  await write("src/a.ts", "one")
  await write("src/b.ts", "one")
  await write("src/nested/c.ts", "one")
})

afterEach(() => Fs.rm(parent, { recursive: true, force: true }))

describe("a recorded observation", () => {
  it.each<Case>([
    ["read", "a rewrite of the same bytes", "src/a.ts", () => write("src/a.ts", "one")],
    ["read", "an edit to another file", "src/a.ts", () => write("src/b.ts", "two")],
    ["probe", "an edit to the found file", "src/a.ts", () => write("src/a.ts", "two")],
    ["probe", "another name appearing", "src/gone.ts", () => write("src/new.ts", "")],
    ["probe", "an edit to the file in its way", "src/a.ts/index.ts", () => write("src/a.ts", "two")],
    ["list", "an edit to a child", "src", () => write("src/a.ts", "two")],
    ["list", "a new grandchild", "src", () => write("src/nested/d.ts", "")]
  ])("of kind %s survives %s", async (kind, _, path, act) => {
    const inputs = observed([kind, path])
    expect(holds(inputs)).toBe(true)
    await act()
    expect(holds(inputs)).toBe(true)
  })

  it.each<Case>([
    ["read", "an edit of equal length", "src/a.ts", () => write("src/a.ts", "two")],
    ["read", "the file's deletion", "src/a.ts", () => Fs.rm(at("src/a.ts"))],
    ["probe", "the found file's deletion", "src/a.ts", () => Fs.rm(at("src/a.ts"))],
    ["probe", "a directory in the file's place", "src/a.ts", () => directory("src/a.ts")],
    ["probe", "the missing file appearing", "src/gone.ts", () => write("src/gone.ts", "")],
    ["probe", "the file in its way becoming a directory", "src/a.ts/index.ts", async () => {
      await directory("src/a.ts")
      await write("src/a.ts/index.ts", "")
    }],
    ["list", "a new child", "src", () => write("src/d.ts", "")],
    ["list", "a removed child", "src", () => Fs.rm(at("src/a.ts"))],
    ["list", "a child changing type", "src", () => directory("src/a.ts")],
    ["list", "a new link among its children", "src", () => link("a.ts", "src/link.ts")],
    ["list", "a new child of the root", "", () => write("ambient.d.ts", "")],
    ["list", "the missing directory appearing empty", "types", () => directory("types")]
  ])("of kind %s ends with %s", async (kind, _, path, act) => {
    const inputs = observed([kind, path])
    expect(holds(inputs)).toBe(true)
    await act()
    expect(holds(inputs)).toBe(false)
  })

  it("of kind list ends when a file replaces a child pipe", async () => {
    await pipe("src/child")
    const inputs = observed(["list", "src"])
    expect(holds(inputs)).toBe(true)
    await Fs.rm(at("src/child"))
    await write("src/child", "")
    expect(holds(inputs)).toBe(false)
  })

  it.each<Kind>(["read", "probe"])("of kind %s ends when a link moves to an identical tree", async (kind) => {
    await write("one/index.ts", "same")
    await write("two/index.ts", "same")
    await link("one", "current")
    const inputs = observed([kind, "current/index.ts"])
    expect(holds(inputs)).toBe(true)
    await Fs.rm(at("current"))
    await link("two", "current")
    expect(holds(inputs)).toBe(false)
  })
})

describe("a recorded pass", () => {
  it("keeps the read of a file it probed first, so an edit still ends it", async () => {
    const inputs = observed(["probe", "src/a.ts"], ["read", "src/a.ts"])
    expect(inputs.map(({ kind, path }) => [kind, path])).toEqual([["probe", "src/a.ts"], ["read", "src/a.ts"]])
    await write("src/a.ts", "two")
    expect(holds(inputs)).toBe(false)
  })

  it("vouches for the first read of a file that changes during the pass", async () => {
    const recorder = record(root)
    recorder.observe(at("src/a.ts"), "read")
    await write("src/a.ts", "two")
    recorder.observe(at("src/a.ts"), "read")
    expect(holds(recorder.snapshot())).toBe(false)
    await write("src/a.ts", "one")
    expect(holds(recorder.snapshot())).toBe(true)
  })

  it("is never valid when it recorded nothing", () => {
    expect(observed()).toEqual([])
    expect(holds([])).toBe(false)
  })

  it.each<Case>([
    ["probe", "a path outside the workspace", "../gone.ts", async () => {}],
    ["probe", "a link out of the workspace", "out.ts", async () => {
      await writeUnder(parent, "outside.ts", "")
      await link("../outside.ts", "out.ts")
    }],
    ["probe", "a link to itself, which doesn't prove absence", "loop.ts", () => link("loop.ts", "loop.ts")],
    ["probe", "a pipe", "pipe", () => pipe("pipe")],
    ["list", "a listing that holds a link", "src", () => link("a.ts", "src/link.ts")],
    ["read", "a file over 8 MiB", "big.ts", () => Fs.writeFile(at("big.ts"), Buffer.alloc(8 * 1024 * 1024 + 1))]
  ])("records nothing after a %s of %s", async (kind, _, path, act) => {
    await act()
    expect(observed(["read", "src/a.ts"])).toHaveLength(1)
    expect(observed(["read", "src/a.ts"], [kind, path], ["read", "src/b.ts"])).toEqual([])
  })

  it("keeps a read of exactly 8 MiB", async () => {
    await Fs.writeFile(at("big.ts"), Buffer.alloc(8 * 1024 * 1024))
    expect(holds(observed(["read", "big.ts"]))).toBe(true)
  })

  it("rejects a stored absence outside the workspace", () => {
    const missing = (path: string): Input => ({ path, kind: "probe", digest: "missing" })
    expect(holds([missing("src/gone.ts")])).toBe(true)
    expect(holds([missing("../gone.ts")])).toBe(false)
  })
})
