/**
 * Shows the tests can fail: breaks one line of the source, in memory, runs the
 * suite, and expects it to notice. Run it with `npm run test:faults`.
 */
import { spawnSync } from "node:child_process"
import { registerHooks } from "node:module"

interface Fault {
  readonly name: string
  readonly file: string
  readonly from: string
  readonly to: string
}

const faults: ReadonlyArray<Fault> = [
  {
    name: "a row that leaves stays counted",
    file: "engine.ts",
    from: "    this.count(this.rows[slot]!, -1)\n",
    to: ""
  },
  {
    name: "a change to a sort value does not move its row",
    file: "engine.ts",
    from: "this.terms.some((term) => !term.same(slot, row))",
    to: "false"
  },
  {
    name: "deleting a search letter only narrows",
    file: "engine.ts",
    from: "this.sift(narrows)\n",
    to: "this.sift(true)\n"
  },
  {
    name: "missing values sort first",
    file: "engine.ts",
    from: "places[index] = value !== value ? last : ",
    to: "places[index] = value !== value ? 0 : "
  },
  {
    name: "a full chunk splits in the wrong place",
    file: "ordered.ts",
    from: "if (at > half) {",
    to: "if (at > full) {"
  },
  {
    name: "an unknown field passes the check",
    file: "program.ts",
    from: "if (!Object.hasOwn(properties, value)) {",
    to: "if (false) {"
  },
  {
    name: "a duration ignores its end",
    file: "format.ts",
    from: "((to === undefined ? undefined : instantOf(row[to])) ?? now) - start",
    to: "now - start"
  }
]

const run = process.env["FAULT"]
if (run !== undefined) {
  // Loaded beside the suite, which runs with this fault, or with none.
  const chosen = faults[Number(run)]
  registerHooks({
    load: (url, context, next) => {
      const loaded = next(url, context)
      if (chosen === undefined || !url.endsWith(`/src/${chosen.file}`)) return loaded
      const source = String(loaded.source)
      if (!source.includes(chosen.from)) throw new Error(`the source no longer has the line to break: ${chosen.name}`)
      return { ...loaded, source: source.replace(chosen.from, chosen.to) }
    }
  })
} else {
  const here = new URL("..", import.meta.url).pathname
  const suite = (fault: number) =>
    spawnSync(process.execPath, ["--import", import.meta.filename, "--test", "test/*.test.ts"], {
      cwd: here,
      encoding: "utf8",
      env: { ...process.env, FAULT: String(fault) }
    })
  const numberOf = (name: string, stdout: string): number =>
    Number(new RegExp(`^ℹ ${name} (\\d+)`, "m").exec(stdout)?.[1])
  // A suite that fails with nothing broken would seem to catch everything.
  const sound = suite(-1)
  if (sound.status !== 0) throw new Error("the suite fails with nothing broken; run npm test")
  const tests = numberOf("tests", sound.stdout)
  let missed = 0
  for (const [index, { name }] of faults.entries()) {
    const { stdout } = suite(index)
    const failed = numberOf("fail", stdout)
    // Every test must have run: a file that would not load has caught nothing.
    const caught = failed > 0 && numberOf("tests", stdout) === tests
    if (!caught) missed += 1
    console.log(`${caught ? "caught" : "MISSED"}: ${name} (${failed} of ${tests} tests failed)`)
  }
  console.log(`${faults.length - missed} of ${faults.length} faults caught`)
  process.exitCode = missed === 0 ? 0 : 1
}
