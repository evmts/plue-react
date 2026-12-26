/** `npm run demo`: the same five commands, planned today and simply run. */
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { compile, type Declarations, draftsOf } from "../bench/engine.ts"
import { type CommandStep, run } from "../src/host.ts"
import { freshDirectory, oneByOne, treeOf, writeFiles } from "../test/disk.ts"

const step = (id: string, script: string): CommandStep => ({ id, command: ["sh", "-ec", script] })
const build = (name: string) =>
  step(name, `sleep 0.6; mkdir -p packages/${name}/dist; tr a-z A-Z < packages/${name}/src/main.txt > packages/${name}/dist/main.txt`)
const steps = [
  build("api"),
  build("site"),
  build("docs"),
  step("bundle", "sleep 0.3; cat packages/*/dist/main.txt > bundle.txt"),
  step("lint", "sleep 0.6; wc -l packages/*/src/*.txt > lint.txt")
]
const declared: Declarations = new Map(steps.map(({ id }) => [id, id === "bundle" || id === "lint"
  ? { reads: [], writes: [`${id}.txt`] }
  : {
    reads: [{ _tag: "Glob", include: [`packages/${id}/src/**`] }],
    writes: [{ _tag: "TreeArtifact", path: `packages/${id}/dist` }]
  }]))

const scratch = freshDirectory("demo")
const workspace = join(scratch, "workspace")
writeFiles(workspace, Object.fromEntries(["api", "site", "docs"].map((name) => [`packages/${name}/src/main.txt`, `${name}\n`])))

console.log("1. Three unrelated package builds, declared with globs, planned by @smthrs/plan today:")
const today = await compile(draftsOf(steps, declared), "published")
console.log(today.ok ? "   compiled" : `   refused (${today.code}): ${today.message}`)

console.log("\n2. The same commands with nothing declared, run at once and checked:")
const first = await run(steps, { workspace, directory: join(scratch, "first"), concurrency: 4 })
const show = (report: typeof first) => {
  for (const { id } of steps) {
    const runs = report.runs.get(id)!
    const used = report.graph.get(id)!
    console.log(`   ${id.padEnd(7)} ran ${runs === 1 ? "once " : `${runs} times`}  ${used.length === 0 ? "needs nothing before it" : `needs ${used.join(", ")}`}`)
  }
  console.log(`   ${Math.round(report.elapsedMs)} ms`)
}
show(first)

console.log("\n3. Again, now that the real dependencies are known:")
show(await run(steps, { workspace, directory: join(scratch, "second"), concurrency: 4, learned: first.graph }))

const answer = oneByOne(workspace, steps, scratch)
first.exportTo(join(scratch, "result"))
const same = isDeepStrictEqual(treeOf(join(scratch, "result")), answer.tree)
console.log(`\n4. One by one takes ${Math.round(answer.elapsedMs)} ms. Every file is ${same ? "identical" : "NOT IDENTICAL"}.`)
if (!same || today.ok) process.exitCode = 1
