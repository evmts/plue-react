import { createHash } from "node:crypto"
import * as Fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import * as EnvironmentReads from "../src/internal/EnvironmentReads.ts"
import * as Reads from "../src/internal/ObservedReads.ts"
import { parseModules } from "../src/internal/ParseModule.ts"

const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) Fs.rmSync(root, { recursive: true, force: true })
})

/** The names one module reads, and how many modules of each batch reached the real compiler. */
const collected = (text: string, names: ReadonlyArray<string> = ["SHA", "MORE"]) => {
  const batches: Array<number> = []
  const collector = EnvironmentReads.collect(names, (inputs) => {
    batches.push(inputs.length)
    return parseModules(inputs)
  })
  collector.source("module.ts", Buffer.from(text))
  return { names: [...collector.finish()], batches }
}

describe("modules that hold no way to the environment", () => {
  it.each([
    ["an unrelated identifier", "export const envelope = environment()"],
    ["an unrelated property", "options.env.SHA"],
    ["a string", "export const example = 'env'"]
  ])("does not parse %s, where the parser finds nothing", (_label, text) => {
    expect(collected(text)).toEqual({ names: [], batches: [] })
    // The same text beside one certain read is parsed, and that read is all there is in it.
    expect(collected(`${text}\n;process.env.CERTAIN\n`, ["SHA", "MORE", "CERTAIN"]))
      .toEqual({ names: ["CERTAIN"], batches: [1] })
  })

  it.each([
    "process .env.SHA",
    "process\n.env.SHA",
    "process./* c */env.SHA",
    "process?.env.SHA",
    "typeof process.env.SHA",
    "process.cwd(); process.env.SHA",
    "(typeof process === 'object' ? process : {}).env.SHA",
    "const all = globalThis; all.process.env.SHA",
    "globalThis.Bun.env.SHA",
    "global[\"pro\" + \"cess\"].env.SHA",
    "import.meta.env.SHA",
    "import . meta.env.SHA",
    "import\u00a0.meta.env.SHA",
    "import\ufeff.meta.env.SHA",
    "import\u2028.meta.env.SHA",
    "import/* c */.meta.env.SHA",
    String.raw`process.\u0065nv.SHA`,
    String.raw`process.e\u006ev.SHA`,
    String.raw`pr\u006fcess.env.SHA`,
    String.raw`pr\u006Fcess.env.SHA`,
    String.raw`\u{0070}rocess.env.SHA`,
    String.raw`require("\x70rocess").env.SHA`,
    String.raw`require("pro\cess").env.SHA`,
    String.raw`require("node\x3aprocess").env.SHA`,
    "require(\"pro\\\ncess\").env.SHA"
  ])("still finds the read in %j", (text) => {
    expect(collected(text)).toEqual({ names: ["SHA"], batches: [1] })
  })

  it("still parses a module name written with an octal escape", () => {
    expect(collected(String.raw`require("\160rocess").env.SHA`).batches).toEqual([1])
  })

  it("still keeps every name where the runtime escapes", () => {
    for (const text of ["inspect(process)", "export default globalThis.process", "const { [key]: v } = process"]) {
      expect(collected(text)).toEqual({ names: ["SHA", "MORE"], batches: [1] })
    }
  })
})

describe("work done once in a reading", () => {
  it("shares an analysis between a caller that gives the digest and one that does not", () => {
    const text = Buffer.from("// given-digest\nexport const x = process.env.GIVEN_DIGEST\n")
    const digest = createHash("sha256").update(text).digest("hex")
    const cold = EnvironmentReads.collect(["GIVEN_DIGEST", "GIVEN_ABSENT"])
    cold.source("a.ts", text, digest)
    expect([...cold.finish()]).toEqual(["GIVEN_DIGEST"])
    const warm = EnvironmentReads.collect(["GIVEN_DIGEST"])
    warm.source("b.ts", text)
    expect(warm.complete()).toBe(true)
  })

  it("lists a directory once and still tells its producer's names from its own", () => {
    const root = Fs.realpathSync(Fs.mkdtempSync(join(tmpdir(), "smithers-list-once-")))
    roots.push(root)
    const directory = join(root, "dir")
    Fs.mkdirSync(directory)
    for (const name of ["made", "skipped", "source"]) Fs.writeFileSync(join(directory, name), name)
    const listed = new Map<string, number>()
    const result = Reads.record(
      Reads.read(() => [`10 getdents64(3<${directory}>, 0x1 /* 3 entries */, 32768) = 96`], root),
      {
        root,
        ignore: [join(directory, "skipped")],
        startedMs: Infinity,
        producers: [{
          label: "//:producer",
          id: "artifact",
          made: new Set(),
          touched: new Set([join(directory, "made")])
        }],
        io: {
          ...Reads.defaultIo,
          readdir: (path) => {
            listed.set(path, (listed.get(path) ?? 0) + 1)
            return Reads.defaultIo.readdir(path)
          }
        }
      }
    )
    expect(result).toMatchObject({
      lists: [["dir", Reads.listing(directory, ["made", "skipped"]), ["skipped"], [["made", 0, "f"]]]]
    })
    expect(listed.get(directory)).toBe(1)
    if ("refusal" in result) return
    expect(Reads.changed(result, root)).toBeUndefined()
    Fs.writeFileSync(join(directory, "new"), "")
    expect(Reads.changed(result, root)).toBe("dir gained or lost an entry")
  })
})
