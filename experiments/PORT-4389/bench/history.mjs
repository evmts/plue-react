/**
 * Replays real dependency changes of this repository over its real flows.
 *
 *   node bench/history.mjs <cache directory>
 *
 * The commits hold every distinct pnpm 9 lockfile with a `.smithers/flows`
 * project found among 44 recent pull request heads and a seeded sample of 600
 * branch heads. Without commit dates, each lockfile is compared with its
 * nearest neighbour (a minimum spanning tree over changed lines), which stands
 * for one landed change or several.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { defaultHost } from "../src/approvals.ts"
import { base, Effect, Path, platform, Registry } from "../src/base.ts"
import { explain } from "../src/closure.ts"
import { locate, mayRunCommands, measuring, merged, queryOf } from "../src/dependencies.ts"
import { parseYaml, pnpmReach } from "../test/reference.ts"

const commits = `
  0178f77b98f3aa0faeb2e161f528042e5391cdb5
  0560bf5aa1edd5a769832f6d580b78dc7b7fb91c
  1345f08533cb0e73cccd4b096eb5002e931c1d4a
  196414a1ef226d82cf9a4e7d1a76f1bca437adc8
  2b8b3ebf27a58c811153fb1ee2f8056c3ba2d776
  2c84361214130aa5c31448bdcd0b5d941ed21f58
  34895a11b54c2f4a6416b44926b6df1cb82cf627
  3622776c1012d8193fe98b5710e18252e01fb4a9
  39a55b9de47e3cc7f64c04993a471cb6b518491c
  4a3eea54044735f504d936208812aa30c74d0fb9
  5c36038465032c38d7220fe567b20659c08df474
  62e1b6400b4b16af4e1a33482a0b4a1a966c6370
  6777e7d1b0d50cd74fee70420509880b18d2185b
  966b070421e08167f45a1df52f5d6fce4a4c06a3
  9dda8a872b3e63e72cf16b2fb2cbaaf708440b85
  9fedd40f91be799f8c14d396ed750754140cec19
  a54e38e435a8536e16605e350aff07b9c21fdfaa
  aeb5058b55b7710e12c448ddfb465af71d39690d
  b71abce9998266853f54d3cfd126c346a021b0a9
  c0c7595e8a54e1e6d8e6fba1eeda8398290f4952
  d0ccb1626da58feb8a7666b07520e15c880d39d0
  da74ae3f97b3f833f4118c82d9bb83b327c2131d
  deeacbbee5501f03be84b4f9b6a3e3fd6a2e6e38
  ec863da599560e75691bd55f1492ee29ab8f24ee
`
  .trim()
  .split(/\s+/)

const cache = process.argv[2]
mkdirSync(cache, { recursive: true })
const states = [{ name: "base", text: readFileSync(join(base, "pnpm-lock.yaml"), "utf8") }]
for (const commit of commits) {
  const file = join(cache, `${commit}.yaml`)
  if (!existsSync(file)) {
    const response = await fetch(`https://raw.githubusercontent.com/smithersai/smithers/${commit}/pnpm-lock.yaml`)
    if (!response.ok) throw new Error(`${commit}: ${response.status}`)
    writeFileSync(file, await response.text())
  }
  states.push({ name: commit.slice(0, 8), text: readFileSync(file, "utf8") })
}

const { found, located, path } = await Effect.runPromise(
  Effect.gen(function* () {
    return { found: yield* (yield* Registry.Registry).list(), located: yield* locate(base), path: yield* Path.Path }
  }).pipe(Effect.provide(Registry.layerProject({ root: base })), Effect.provide(platform))
)
const at = (text) => ({
  ...located,
  installed: undefined,
  files: new Map([["pnpm-lock.yaml", new TextEncoder().encode(text)]])
})

const lines = states.map(({ text }) => {
  const counts = new Map()
  for (const line of text.split("\n")) counts.set(line, (counts.get(line) ?? 0) + 1)
  return counts
})
const distance = (left, right) => {
  let changed = 0
  for (const [line, count] of left) changed += Math.max(0, count - (right.get(line) ?? 0))
  for (const [line, count] of right) changed += Math.max(0, count - (left.get(line) ?? 0))
  return changed
}
const joined = new Set([0])
const changes = []
while (joined.size < states.length) {
  let best
  for (const from of joined) {
    for (let to = 0; to < states.length; to++) {
      if (joined.has(to)) continue
      const changed = distance(lines[from], lines[to])
      if (best === undefined || changed < best.changed) best = { from, to, changed }
    }
  }
  joined.add(best.to)
  changes.push(best)
}
changes.sort((left, right) => left.changed - right.changed)

const documents = states.map(({ text }) => parseYaml(text))
const packageOf = (specifier) => specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/")
const reference = (state, query) =>
  query.directories
    .map(
      (directory) =>
        pnpmReach(documents[state], {
          directory: directory || ".",
          names: [...new Set(query.specifiers.map(packageOf))]
        }).text
    )
    .concat(pnpmReach(documents[state], { directory: ".", names: query.host }).text)
    .join()

const share = (count, total) => `${count}/${total} (${((100 * count) / total).toFixed(1)}%)`
const identity = (measured) => (measured._tag === "Closure" ? measured.closure.digest : measured.digest)
const measures = states.map(({ text }) => measuring(at(text)))
const runners = found.filter(mayRunCommands).length
console.log(
  `${found.length} flows, ${runners} may run commands; ${states.length} lockfiles, ${changes.length} real changes`
)
for (const [host, hosted] of [
  ["host included", defaultHost],
  ["host counted separately", []]
]) {
  for (const [commands, rule] of [
    ["whole", "a flow that may run commands keeps the whole lockfile"],
    ["ignored", "commands not covered"]
  ]) {
    const [loose, queries] = ["ignored", commands].map((rule) =>
      found.map((descriptor) => queryOf(descriptor, located, hosted, path, rule))
    )
    const totals = { asked: 0, skipped: 0, today: 0, project: 0, flow: 0 }
    const wrong = { kept: 0, refused: 0, unexplained: 0 }
    const rows = changes.map(({ changed, from, to }) => {
      // Today's flows can import a package an older lockfile does not declare.
      // That flow did not exist yet, so no variant is asked about it.
      const existed = queries.filter((_, index) =>
        [from, to].every((state) => measures[state](loose[index])._tag === "Closure")
      )
      const together = merged(existed, measures[from])
      const row = {
        "changed lines": changed,
        asked: existed.length,
        today: 0,
        project: 0,
        flow: 0,
        "nearest cause": ""
      }
      const known = new Map()
      for (const [index, query] of existed.entries()) {
        const [before, after] = [from, to].map((state) => measures[state](query))
        const stands = identity(before) === identity(after)
        if (stands) row.flow++
        if (identity(measures[from](together[index])) === identity(measures[to](together[index]))) row.project++
        if (before._tag === "Whole") continue
        const why = stands ? [] : explain(before.closure, after.closure)
        if (!stands && why.length === 0) wrong.unexplained++
        row["nearest cause"] ||= why[0]?.name ?? ""
        const key = JSON.stringify([query.directories, query.specifiers])
        if (!known.has(key)) known.set(key, reference(from, query) === reference(to, query))
        if (stands && !known.get(key)) wrong.kept++
        if (!stands && known.get(key)) wrong.refused++
      }
      if (states[from].text === states[to].text) row.today = existed.length
      totals.skipped += queries.length - existed.length
      for (const field of ["asked", "today", "project", "flow"]) totals[field] += row[field]
      return row
    })
    console.log(`\n${host}, ${rule}: approvals that survive a real change`)
    console.table(rows)
    const [today, project, flow] = ["today", "project", "flow"].map((field) => share(totals[field], totals.asked))
    console.log({ today, project, flow, "skipped, flow newer than lockfile": totals.skipped })
    console.log("disagreements with the reference:", wrong)
  }
}
