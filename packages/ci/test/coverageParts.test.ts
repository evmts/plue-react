/**
 * `//packages/ci:test` runs as four parts, and each source is held to 100% coverage by exactly one of them
 * (vitest.config.ts). A part once excluded what the earlier parts named, which no later part included: a list that
 * did nothing and read as a hand-off (R1-Fable-D3-058). The hand-off that matters is checked here instead.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { held, heldBy } from "../vitest.config.ts"
import cli from "../vitest.part-cli.config.ts"
import native from "../vitest.part-native.config.ts"
import replay from "../vitest.part-replay.config.ts"
import rest from "../vitest.part-rest.config.ts"
import { missedLocations } from "../vitest.shortfall.ts"

const root = join(import.meta.dirname, "..")
const sources = (readdirSync(join(root, "src"), { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1).replaceAll("\\", "/"))
  .sort()

/** Whether a pattern of `held` names a file: a directory's `/**`, or the file itself. */
const names = (pattern: string, file: string): boolean =>
  pattern.endsWith("/**") ? file.startsWith(pattern.slice(0, -2)) : pattern === file

describe("the four parts of //packages/ci:test", () => {
  const parts = Object.keys(held) as Array<keyof typeof held>

  it("keep the package root traceable for file-level reuse without relaxing merged coverage", () => {
    // The planner treats an open directory probe in shared configuration as a reason to run every part whole.
    const shared = readFileSync(join(root, "vitest.config.ts"), "utf8")
    expect(shared).not.toMatch(/\bimport\.meta\.(?:dirname|filename)\b/)
    for (const config of [cli, replay, native, rest]) {
      expect(config.root).toBe(root)
      expect(config.test?.coverage).toMatchObject({
        enabled: true,
        thresholds: { branches: 100, functions: 100, lines: 100, statements: 100 }
      })
    }
  })

  it("keeps the shared teardown and environment in every part that starts nested replays", () => {
    for (const config of [cli, native, replay]) {
      const hooks = config.test.globalSetup
      expect(hooks.at(-1)).toBe("./test/cli/replayHome.ts")
      expect(hooks.slice(0, -1)).toEqual(rest.test?.globalSetup)
    }
  })

  it("hold every source between them, each source in exactly one part", () => {
    expect(sources.length).toBeGreaterThan(100)
    const holders = (file: string) => parts.filter((part) => held[part].some((pattern) => names(pattern, file)))
    expect(sources.filter((file) => holders(file).length > 1)).toEqual([])
    // What no part names is `testRest`'s, so nothing is left to no part.
    const byRest = sources.filter((file) => holders(file).length === 0)
    expect(byRest.length).toBeGreaterThan(0)
    for (const part of parts) expect(sources.some((file) => holders(file).includes(part)), part).toBe(true)
  })

  it("name only sources that exist", () => {
    for (const pattern of Object.values(held).flat()) {
      expect(sources.some((file) => names(pattern, file)), pattern).toBe(true)
    }
  })

  it("leave nothing out of a part but in testRest, which leaves out all the others hold", () => {
    for (const part of parts) expect(heldBy(part)).toEqual({ coverage: [...held[part]] })
    const coverage = (config: typeof rest) =>
      config.test?.coverage as { include: Array<string>; exclude: Array<string> }
    for (const [part, config] of [["cli", cli], ["replay", replay], ["native", native]] as const) {
      expect(coverage(config).include).toEqual([...held[part]])
      expect(coverage(config).exclude.filter((pattern) => pattern.startsWith("src/"))).toEqual([])
    }
    expect(coverage(rest).include).toEqual(["src/**"])
    expect(coverage(rest).exclude.filter((pattern) => pattern.startsWith("src/"))).toEqual(Object.values(held).flat())
  })
})

describe("coverage shortfall locations", () => {
  const at = (line: number, column = 0) => ({ start: { line, column } })
  const empty = { f: {}, fnMap: {}, b: {}, branchMap: {}, s: {}, statementMap: {} }

  it("points to an uncalled function even when every statement on the line ran", () => {
    expect(missedLocations({
      ...empty,
      f: { outer: 1, callback: 0 },
      fnMap: { outer: { loc: at(10) }, callback: { decl: at(10, 19), loc: at(10, 25) } },
      s: { return: 1 },
      statementMap: { return: at(10) }
    })).toBe(" Missing functions 10:20.")
  })

  it("uses only missed arms and falls back to the parent for an implicit else", () => {
    expect(missedLocations({
      ...empty,
      b: { first: [1, 0], next: [0, 1] },
      branchMap: {
        first: { loc: at(11, 4), locations: [at(11, 11), { start: {} }] },
        next: { loc: at(9), locations: [at(9, 2), at(9, 7)] }
      }
    })).toBe(" Missing branches 9:3, 11:5.")
  })

  it("sorts and deduplicates locations before limiting each measure", () => {
    const lines = [100, 5, 4, 4, 6, 2, 7]
    expect(missedLocations({
      ...empty,
      s: Object.fromEntries(lines.map((_, i) => [i, 0])),
      statementMap: Object.fromEntries(lines.map((line, i) => [i, at(line)]))
    })).toBe(" Missing statements 2:1, 4:1, 5:1, 6:1, 7:1 (+1 more).")
  })

  it("omits missing locations and never invents a line or column", () => {
    expect(missedLocations(undefined)).toBe("")
    expect(missedLocations(empty)).toBe("")
    expect(missedLocations({ ...empty, f: { lost: 0 } })).toBe("")
    expect(missedLocations({ ...empty, s: { one: 0 }, statementMap: { one: { start: { line: 1 } } } }))
      .toBe(" Missing statements 1.")
  })
})
