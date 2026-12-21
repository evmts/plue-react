import * as Fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as EnvironmentReads from "../src/internal/EnvironmentReads.ts"
import * as Reads from "../src/internal/ObservedReads.ts"
import { parseModules } from "../src/internal/ParseModule.ts"

const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) Fs.rmSync(root, { recursive: true, force: true })
})

describe("EnvironmentReads early-stop preserving byte-bound module cache", () => {
  it("reuses complete static analyses across calls without re-parsing and ignores .d.ts/clean files", () => {
    const fileA = Buffer.from("// reuse-a\nexport const a = process.env.V2_SHA\n")
    const fileB = Buffer.from("// reuse-b\nexport const b = process.env.V2_MORE\n")

    // Cold run keeps ABSENT missing so both files walk completely and populate the cache.
    const cold = EnvironmentReads.collect(["V2_SHA", "V2_MORE", "V2_ABSENT"])
    cold.source("src/a.ts", fileA)
    cold.source("src/b.ts", fileB)
    expect(cold.complete()).toBe(false)
    expect([...cold.finish()].sort()).toEqual(["V2_MORE", "V2_SHA"])

    // Warm run completes immediately during source() before finish(), proving cache hits.
    const warm = EnvironmentReads.collect(["V2_SHA", "V2_MORE"])
    warm.source("other/a.ts", fileA)
    expect(warm.complete()).toBe(false)
    warm.source("types/skip.d.ts", fileB)
    warm.source("src/plain.ts", Buffer.from("export const plain = 1 + 2\n"))
    expect(warm.complete()).toBe(false)
    warm.source("other/b.ts", fileB)
    expect(warm.complete()).toBe(true)
    expect([...warm.finish()].sort()).toEqual(["V2_MORE", "V2_SHA"])
  })

  it("preserves cold early-stop without storing partial static results", () => {
    const padding = Array.from({ length: 200 }, (_, index) => `export const p_${index} = ${index}`).join("\n")
    const earlyBundle = Buffer.from(
      `// early-stop-partial-guard\nexport const first = process.env.EARLY_ONE\n${padding}\n` +
        "export const last = process.env.EARLY_TWO\n"
    )

    // Cold call hits EARLY_ONE on line 1 -> exits early without walking the tail -> MUST NOT cache a partial entry.
    const early = EnvironmentReads.collect(["EARLY_ONE"])
    early.source("dist/bundle.js", earlyBundle)
    expect(early.complete()).toBe(false)
    expect([...early.finish()]).toEqual(["EARLY_ONE"])

    // Repeat narrow query MUST still miss (complete() stays false before finish()), proving no partial cache entry.
    const probe = EnvironmentReads.collect(["EARLY_ONE"])
    probe.source("dist/bundle.js", earlyBundle)
    expect(probe.complete()).toBe(false)
    expect([...probe.finish()]).toEqual(["EARLY_ONE"])

    // Wider query that keeps complete() false walks the whole bundle, finds EARLY_TWO too, and caches completely.
    const wide = EnvironmentReads.collect(["EARLY_ONE", "EARLY_TWO", "EARLY_ABSENT"])
    wide.source("dist/bundle.js", earlyBundle)
    expect(wide.complete()).toBe(false)
    expect([...wide.finish()].sort()).toEqual(["EARLY_ONE", "EARLY_TWO"])

    // Now the complete entry IS cached and satisfies ["EARLY_ONE", "EARLY_TWO"] immediately in source().
    const warmWide = EnvironmentReads.collect(["EARLY_ONE", "EARLY_TWO"])
    warmWide.source("dist/bundle.js", earlyBundle)
    expect(warmWide.complete()).toBe(true)
    expect([...warmWide.finish()].sort()).toEqual(["EARLY_ONE", "EARLY_TWO"])
  })

  it("preserves early-stop on dynamic uncertainty while caching uncertain for warm short-circuit", () => {
    const padding = Array.from({ length: 200 }, (_, index) => `export const d_${index} = ${index}`).join("\n")
    const dynamicBundle = Buffer.from(
      `// dynamic-uncertain-early\nexport const all = Object.keys(process.env)\n${padding}\n`
    )
    const uncached = Buffer.from("// uncached-brand-new\nexport const x = process.env.DYN_A\n")

    const cold = EnvironmentReads.collect(["DYN_A", "DYN_B"])
    cold.source("node_modules/tool/index.js", dynamicBundle)
    expect(cold.complete()).toBe(false)
    expect([...cold.finish()].sort()).toEqual(["DYN_A", "DYN_B"])

    // Warm hit on cached "uncertain" immediately completes and drops queued uncached files before finish().
    const warm = EnvironmentReads.collect(["DYN_A", "DYN_B"])
    warm.source("src/fresh.ts", uncached)
    expect(warm.complete()).toBe(false)
    warm.source("node_modules/tool/index.js", dynamicBundle)
    expect(warm.complete()).toBe(true)
    expect([...warm.finish()].sort()).toEqual(["DYN_A", "DYN_B"])
  })

  it("caches candidate-independent static names on complete walks and skips unwalked trailing batch files", () => {
    const multi = Buffer.from("// narrow-to-wide\nexport const pair = [process.env.NW_1, process.env.NW_2]\n")

    // Complete walk with NW_ABSENT missing caches both NW_1 and NW_2 (even though NW_2 was not a candidate yet).
    const narrow = EnvironmentReads.collect(["NW_1", "NW_ABSENT"])
    narrow.source("src/multi.ts", multi)
    expect([...narrow.finish()]).toEqual(["NW_1"])

    // Later wider query hits cache immediately and recovers NW_2 without re-parsing.
    const wider = EnvironmentReads.collect(["NW_1", "NW_2"])
    wider.source("src/multi.ts", multi)
    expect(wider.complete()).toBe(true)
    expect([...wider.finish()].sort()).toEqual(["NW_1", "NW_2"])

    // Warm hit on a cached static entry filters strictly to the caller's candidates without leaking other cached names.
    const filtered = EnvironmentReads.collect(["NW_1", "NW_OTHER"])
    filtered.source("src/multi.ts", multi)
    expect(filtered.complete()).toBe(false)
    expect([...filtered.finish()]).toEqual(["NW_1"])

    const disjoint = EnvironmentReads.collect(["NW_OTHER"])
    disjoint.source("src/multi.ts", multi)
    expect(disjoint.complete()).toBe(false)
    expect([...disjoint.finish()]).toEqual([])

    // Trailing batch file skipped after earlier dynamic uncertain break is NOT cached.
    const dynFirst = Buffer.from("// trailing-batch-dyn\nexport const k = Object.keys(process.env)\n")
    const skippedSecond = Buffer.from("// trailing-batch-second\nexport const s = process.env.TRAIL_ONLY\n")
    const batch = EnvironmentReads.collect(["TRAIL_ONLY", "TRAIL_OTHER"])
    batch.source("src/first.ts", dynFirst)
    batch.source("src/second.ts", skippedSecond)
    expect([...batch.finish()].sort()).toEqual(["TRAIL_ONLY", "TRAIL_OTHER"])

    const checkSecond = EnvironmentReads.collect(["TRAIL_ONLY"])
    checkSecond.source("src/second.ts", skippedSecond)
    expect(checkSecond.complete()).toBe(false)
    expect([...checkSecond.finish()]).toEqual(["TRAIL_ONLY"])
  })

  it("deduplicates identical modules within a batch and handles interleaved cache overwrites cleanly", () => {
    const dup = Buffer.from("// in-batch-dedup\nexport const x = process.env.DEDUP_VAR\n")
    const collector = EnvironmentReads.collect(["DEDUP_VAR", "DEDUP_ABSENT"])
    for (let index = 0; index < 8; index++) collector.source(`pkg-${index}/index.js`, dup)
    expect([...collector.finish()]).toEqual(["DEDUP_VAR"])

    // Two collectors queue the same uncached file before either flushes -> second flush overwrites cleanly.
    const raced = Buffer.from("// interleaved-overwrite\nexport const r = process.env.RACE_VAR\n")
    const first = EnvironmentReads.collect(["RACE_VAR", "RACE_ABSENT"])
    const second = EnvironmentReads.collect(["RACE_VAR", "RACE_ABSENT"])
    first.source("src/raced.ts", raced)
    second.source("src/raced.ts", raced)
    expect([...first.finish()]).toEqual(["RACE_VAR"])
    expect([...second.finish()]).toEqual(["RACE_VAR"])

    const warm = EnvironmentReads.collect(["RACE_VAR"])
    warm.source("src/raced.ts", raced)
    expect(warm.complete()).toBe(true)
    expect([...warm.finish()]).toEqual(["RACE_VAR"])
  })

  it("separates identical bytes by syntax extension and invalidates immediately on 1-byte edits", () => {
    const sameBytes = Buffer.from("// ext-sep\nexport const value = <any>process.env.EXT_SHA\n")

    const asTs = EnvironmentReads.collect(["EXT_SHA", "EXT_ABSENT"])
    asTs.source("src/file.ts", sameBytes)
    expect([...asTs.finish()]).toEqual(["EXT_SHA"])

    // Same bytes under .tsx MUST miss .ts entry and parse under TSX grammar.
    const asTsx = EnvironmentReads.collect(["EXT_SHA"])
    asTsx.source("src/file.tsx", sameBytes)
    expect(asTsx.complete()).toBe(false)
    expect([...asTsx.finish()]).toEqual([])

    // 1-byte mutation at identical path invalidates immediately.
    const before = Buffer.from("// mut-check\nexport const x = process.env.MUT_A\n")
    const after = Buffer.from("// mut-check\nexport const x = process.env.MUT_B\n")
    const c1 = EnvironmentReads.collect(["MUT_A", "MUT_B", "MUT_ABSENT"])
    c1.source("src/mut.ts", before)
    expect([...c1.finish()]).toEqual(["MUT_A"])

    const c2 = EnvironmentReads.collect(["MUT_B"])
    c2.source("src/mut.ts", after)
    expect(c2.complete()).toBe(false)
    expect([...c2.finish()]).toEqual(["MUT_B"])

    // Caller mutating a Buffer after source() must not corrupt the cached analysis.
    const mutable = Buffer.from("// buf-mut\nexport const x = process.env.BUF_A\n")
    const c3 = EnvironmentReads.collect(["BUF_A", "BUF_B", "BUF_ABSENT"])
    c3.source("src/buf.ts", mutable)
    mutable.write("// buf-mut\nexport const x = process.env.BUF_B\n")
    expect([...c3.finish()]).toEqual(["BUF_A"])

    const c4 = EnvironmentReads.collect(["BUF_B"])
    c4.source("src/buf.ts", mutable)
    expect(c4.complete()).toBe(false)
    expect([...c4.finish()]).toEqual(["BUF_B"])
  })

  it("enforces pure byte-bound LRU eviction and rejects single entries exceeding maxEntryBytes", () => {
    // Oversized static analysis (> 16 KiB) still applies accurately but is never cached.
    const manyNames = Array.from({ length: 650 }, (_, index) => `void process.env.BIG_NAME_${index}`).join("\n")
    const oversizedStatic = Buffer.from(`// oversized-static\n${manyNames}\n`)
    const r1 = EnvironmentReads.collect(["BIG_NAME_0", "BIG_NAME_649", "BIG_ABSENT"])
    r1.source("src/oversized.ts", oversizedStatic)
    expect([...r1.finish()].sort()).toEqual(["BIG_NAME_0", "BIG_NAME_649"])

    const r2 = EnvironmentReads.collect(["BIG_NAME_0", "BIG_NAME_649"])
    r2.source("src/oversized.ts", oversizedStatic)
    expect(r2.complete()).toBe(false)
    expect([...r2.finish()].sort()).toEqual(["BIG_NAME_0", "BIG_NAME_649"])

    // Same oversized file with dynamic escape caches compact "uncertain" entry cleanly.
    const oversizedDyn = Buffer.from(`// oversized-dyn\n${manyNames}\nObject.keys(process.env)\n`)
    const r3 = EnvironmentReads.collect(["BIG_NAME_0", "BIG_ABSENT"])
    r3.source("src/oversized-dyn.ts", oversizedDyn)
    expect([...r3.finish()].sort()).toEqual(["BIG_ABSENT", "BIG_NAME_0"])

    const r4 = EnvironmentReads.collect(["BIG_NAME_0", "BIG_ABSENT"])
    r4.source("src/oversized-dyn.ts", oversizedDyn)
    expect(r4.complete()).toBe(true)
    expect([...r4.finish()].sort()).toEqual(["BIG_ABSENT", "BIG_NAME_0"])

    // Pure byte-bound LRU eviction across 4 MiB total budget (~15 KiB per entry × 290 entries > 4 MiB).
    const evictedSeed = Buffer.from("// lru-evict-seed\nexport const e = Object.keys(process.env)\n")
    const keptSeed = Buffer.from("// lru-kept-seed\nexport const k = Object.keys(process.env)\n")
    const seedA = EnvironmentReads.collect(["LRU_A", "LRU_B"])
    seedA.source("src/evict.ts", evictedSeed)
    seedA.finish()
    const seedB = EnvironmentReads.collect(["LRU_A", "LRU_B"])
    seedB.source("src/kept.ts", keptSeed)
    seedB.finish()

    // Insert ~2.5 MiB of filler entries, refresh keptSeed as MRU, then insert another ~2.5 MiB to exceed 4 MiB.
    const makeFiller = (group: number) =>
      Buffer.from(
        `// filler-${group}\n` +
          Array.from({ length: 390 }, (_, index) => `void process.env.FILL_${group}_${index}`).join("\n") +
          "\n"
      )
    const fill1 = EnvironmentReads.collect(["NEVER_MATCHED_FILLER"])
    for (let group = 0; group < 160; group++) fill1.source(`filler/g${group}.ts`, makeFiller(group))
    expect([...fill1.finish()]).toEqual([])

    // Refresh keptSeed before pushing over 4 MiB so evictedSeed is evicted while keptSeed survives.
    const touchKept = EnvironmentReads.collect(["LRU_A", "LRU_B"])
    touchKept.source("src/kept.ts", keptSeed)
    expect(touchKept.complete()).toBe(true)
    touchKept.finish()

    const fill2 = EnvironmentReads.collect(["NEVER_MATCHED_FILLER"])
    for (let group = 160; group < 320; group++) fill2.source(`filler/g${group}.ts`, makeFiller(group))
    expect([...fill2.finish()]).toEqual([])

    const checkKept = EnvironmentReads.collect(["LRU_A", "LRU_B"])
    checkKept.source("src/kept.ts", keptSeed)
    expect(checkKept.complete()).toBe(true)

    const checkEvicted = EnvironmentReads.collect(["LRU_A", "LRU_B"])
    checkEvicted.source("src/evict.ts", evictedSeed)
    expect(checkEvicted.complete()).toBe(false)
    expect([...checkEvicted.finish()].sort()).toEqual(["LRU_A", "LRU_B"])
  })

  it("bypasses cache for custom parsers, fails closed on errors and starts cold on module reset", async () => {
    // Custom parser bypasses cache even for non-candidate reads and keeps exact batch sizes.
    const batches: Array<number> = []
    const customPartial = EnvironmentReads.collect(["C_SHA", "C_ABSENT"], (inputs) => {
      batches.push(inputs.length)
      return parseModules(inputs)
    })
    customPartial.source("a.ts", Buffer.from("export const x = [process.env.C_SHA, process.env.C_IGNORED]\n"))
    expect([...customPartial.finish()]).toEqual(["C_SHA"])
    expect(batches).toEqual([1])

    const text = Buffer.from("process.env.SHA; process.env.MORE")
    const dupBatches: Array<number> = []
    const customDup = EnvironmentReads.collect(["SHA", "MORE"], (inputs) => {
      dupBatches.push(inputs.length)
      return parseModules(inputs)
    })
    for (let index = 0; index < 130; index++) customDup.source(`${index}.js`, text)
    expect([...customDup.finish()].sort()).toEqual(["MORE", "SHA"])
    expect(dupBatches).toEqual([128])

    // Throwing parser fails closed without poisoning subsequent default runs.
    const payload = Buffer.from("// fail-closed-probe\nexport const p = process.env.FC_ONLY\n")
    const broken = EnvironmentReads.collect(["FC_ONLY", "FC_OTHER"], () => {
      throw new Error("compiler unavailable")
    })
    broken.source("src/fc.ts", payload)
    expect([...broken.finish()].sort()).toEqual(["FC_ONLY", "FC_OTHER"])

    const healthy = EnvironmentReads.collect(["FC_ONLY", "FC_OTHER"])
    healthy.source("src/fc.ts", payload)
    expect([...healthy.finish()]).toEqual(["FC_ONLY"])

    // Lifecycle check: a freshly loaded module instance starts with a cold empty cache.
    const lifePayload = Buffer.from("// lifecycle-fresh\nexport const l = Object.keys(process.env)\n")
    const warm1 = EnvironmentReads.collect(["L_A", "L_B"])
    warm1.source("src/life.ts", lifePayload)
    warm1.finish()
    const warm2 = EnvironmentReads.collect(["L_A", "L_B"])
    warm2.source("src/life.ts", lifePayload)
    expect(warm2.complete()).toBe(true)

    vi.resetModules()
    const FreshEnvReads = await import("../src/internal/EnvironmentReads.ts")
    const freshCold = FreshEnvReads.collect(["L_A", "L_B"])
    freshCold.source("src/life.ts", lifePayload)
    expect(freshCold.complete()).toBe(false)
    expect([...freshCold.finish()].sort()).toEqual(["L_A", "L_B"])
  })

  it("integrates with ObservedReads.record() and ObservedReads.changed() across edits", () => {
    const root = Fs.realpathSync(Fs.mkdtempSync(join(tmpdir(), "smithers-env-cache-v2-")))
    roots.push(root)
    const file = join(root, "app.ts")
    const values = { SHA: "one", RUN_ID: "42", UNUSED: "secret" }
    const runRecord = () => {
      const result = Reads.record(
        Reads.read(() => [`10 openat(AT_FDCWD<${root}>, "app.ts", O_RDONLY) = 3`], root),
        {
          root,
          ignore: [],
          startedMs: Infinity,
          variables: { values, text: "node app.ts", ignored: () => new Set() }
        }
      )
      if ("refusal" in result) throw new Error(result.refusal)
      return result
    }

    Fs.writeFileSync(file, "export const x = process.env.SHA\n")
    const first = runRecord()
    expect(first.variables).toEqual([["SHA", Reads.heldAs("one")]])

    const second = runRecord()
    expect(second.variables).toEqual([["SHA", Reads.heldAs("one")]])
    expect(Reads.changed(second, root, undefined, undefined, undefined, { ...values, RUN_ID: "43" })).toBeUndefined()

    Fs.writeFileSync(file, "export const x = process.env.RUN_ID\n")
    const third = runRecord()
    expect(third.variables).toEqual([["RUN_ID", Reads.heldAs("42")]])
    expect(Reads.changed(third, root, undefined, undefined, undefined, { ...values, RUN_ID: "43" }))
      .toBe("the variable RUN_ID has another value")
  })
})
