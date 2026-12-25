/**
 * An ordinary npm web application that also keeps flows, updated the way a
 * dependency bot does it: one direct dependency at a time, each exactly once.
 *
 *   node bench/customer.mjs <empty or reused directory>
 *
 * Every lockfile is resolved by npm itself from the public registry. Nothing is
 * installed. Versions therefore depend on the day it runs.
 */
import { execFile } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import { defaultHost } from "../src/approvals.ts"
import { Effect, Path, platform, Registry } from "../src/base.ts"
import { explain } from "../src/closure.ts"
import { locate, measuring, merged, queryOf } from "../src/dependencies.ts"
import { npmReach } from "../test/reference.ts"

const run = promisify(execFile)
const directory = process.argv[2]
const application = [
  "next",
  "react",
  "react-dom",
  "@tanstack/react-query",
  "zod",
  "date-fns",
  "lodash",
  "stripe",
  "@octokit/rest",
  "cheerio",
  "marked"
]
const development = [
  "typescript",
  "eslint",
  "prettier",
  "vitest",
  "tailwindcss",
  "postcss",
  "@types/node",
  "@types/react",
  "@types/lodash",
  "@playwright/test"
]
/** The host and flow core release together and pin one `effect`. */
const smithers = { "@smthrs/cli": "1.0.0-rc.28", "@smthrs/flow": "1.0.0-rc.28", "@smthrs/plan": "1.0.0-rc.28" }
/** What each flow imports besides `effect` and `@smthrs/flow`. */
const flows = {
  nightly: [],
  triage: ["@octokit/rest"],
  digest: ["cheerio", "marked"],
  billing: ["stripe"],
  dates: ["date-fns", "zod"],
  release: []
}
const capabilities = { release: ["proc:spawn:npm"] }

const manifest = async (name) => (await fetch(`https://registry.npmjs.org/${name}`)).json()
const stable = (found) =>
  Object.keys(found.versions).filter(
    (version) => /^\d+\.\d+\.\d+$/.test(version) && !found.versions[version].deprecated
  )
const order = (left, right) => {
  const [a, b] = [left, right].map((version) => version.split(".").map(Number))
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}
const lock = async (name, dependencies, from) => {
  const at = join(directory, name.replaceAll("/", "_"))
  const file = join(at, "package-lock.json")
  if (existsSync(file)) return readFileSync(file)
  mkdirSync(at, { recursive: true })
  writeFileSync(
    join(at, "package.json"),
    JSON.stringify({ name: "application", private: true, type: "module", dependencies })
  )
  if (from !== undefined) writeFileSync(file, from)
  await run(
    "npm",
    [
      "install",
      "--package-lock-only",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--legacy-peer-deps",
      "--cache",
      join(directory, "npm-cache")
    ],
    { cwd: at, maxBuffer: 1 << 26 }
  )
  return readFileSync(file)
}

mkdirSync(directory, { recursive: true })
const plan = join(directory, "plan.json")
if (!existsSync(plan)) {
  const versions = {}
  for (const name of [...application, ...development]) {
    // Three releases behind the newest: old enough to update, new enough to resolve.
    const found = stable(await manifest(name)).sort(order)
    versions[name] = [found.at(-4) ?? found[0], found.at(-1)]
  }
  const { dependencies = {}, peerDependencies = {} } = (await manifest("@smthrs/flow")).versions["1.0.0-rc.28"]
  versions.effect = [(peerDependencies.effect ?? dependencies.effect).replace(/^[^\d]*/, "")]
  writeFileSync(plan, JSON.stringify(versions, null, 1))
}
const versions = JSON.parse(readFileSync(plan, "utf8"))
const pinned = { ...Object.fromEntries(Object.entries(versions).map(([name, [old]]) => [name, old])), ...smithers }
const before = await lock("baseline", pinned)
const updates = [
  ...[...application, ...development].map((name) => [name, { ...pinned, [name]: versions[name][1] }]),
  [
    "the smithers group",
    {
      ...pinned,
      ...Object.fromEntries(Object.keys(smithers).map((name) => [name, "1.0.0-rc.29"])),
      effect: "4.1.1"
    }
  ]
]

const root = join(directory, "baseline")
for (const [name, imports] of Object.entries(flows)) {
  mkdirSync(join(root, ".smithers/flows", name), { recursive: true })
  writeFileSync(
    join(root, ".smithers/flows", name, "flow.ts"),
    `import { Flow } from "@smthrs/flow"\nimport { Schema } from "effect"\n${imports
      .map((specifier, index) => `import * as used${index} from "${specifier}"`)
      .join(
        "\n"
      )}\nexport default Flow.make("${name}", { description: "${name}", capabilities: ${JSON.stringify(capabilities[name] ?? [])}, payload: {}, success: Schema.Unknown, body: () => [${imports
      .map((_, index) => `used${index}`)
      .join()}] as never })\n`
  )
}
const { found, located, path } = await Effect.runPromise(
  Effect.gen(function* () {
    return { found: yield* (yield* Registry.Registry).list(), located: yield* locate(root), path: yield* Path.Path }
  }).pipe(Effect.provide(Registry.layerProject({ root })), Effect.provide(platform))
)
const at = (contents) =>
  measuring({ ...located, files: new Map([["package-lock.json", contents]]), installed: undefined })
const names = found.map((descriptor) => descriptor.name)

const states = []
for (const [name, dependencies] of updates) states.push([name, await lock(name, dependencies, before)])
const identity = (measured) => (measured._tag === "Closure" ? measured.closure.digest : measured.digest)
const was = at(before)
for (const [label, host] of [
  ["host included", defaultHost],
  ["host counted separately", []]
]) {
  const queries = found.map((descriptor) => queryOf(descriptor, located, host, path))
  const together = merged(queries, was)
  const totals = { possible: names.length * states.length, today: 0, project: 0, flow: 0 }
  const wrong = { kept: 0, refused: 0 }
  const rows = states.map(([update, contents]) => {
    const is = at(contents)
    const row = { update, today: 0, project: 0, flow: 0, refused: "", because: "" }
    const refused = []
    const documents = [before, contents].map((bytes) => JSON.parse(bytes.toString()))
    for (const [index, query] of queries.entries()) {
      const [old, now] = [was(query), is(query)]
      const stands = identity(old) === identity(now)
      if (stands) row.flow++
      else refused.push(names[index])
      if (identity(was(together[index])) === identity(is(together[index]))) row.project++
      if (Buffer.compare(before, contents) === 0) row.today++
      if (old._tag === "Whole") continue
      if (!stands) row.because ||= explain(old.closure, now.closure)[0]?.via.join(" > ") ?? ""
      const [then, next] = documents.map(
        (document) => npmReach(document, { directory: "", names: [...query.specifiers, ...host] }).text
      )
      if (stands && then !== next) wrong.kept++
      if (!stands && then === next) wrong.refused++
    }
    row.refused = refused.length === names.length ? "all" : refused.join(" ")
    for (const field of ["today", "project", "flow"]) totals[field] += row[field]
    return row
  })
  console.log(`\n${label}: of ${names.length} approvals, how many survive each update`)
  console.table(rows)
  console.log(totals)
  console.log("disagreements with the reference:", wrong)
  const sizes = queries
    .map((query) => was(query))
    .map((measured) => Object.keys(measured.closure?.entries ?? {}).length)
  console.log(`${Object.keys(JSON.parse(before.toString()).packages).length} packages in the lockfile, per flow:`)
  console.log(Object.fromEntries(names.map((name, index) => [name, sizes[index] || "whole lockfile"])))
}
