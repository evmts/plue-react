import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { join } from "node:path"
import { test } from "node:test"
import { packages, pnpmLock } from "./project.ts"
import { npmReach, parseYaml, pnpmReach } from "./reference.ts"

// The seeded-fault run points this at a deliberately broken copy.
const source = process.env.CANDIDATE ?? new URL("../src", import.meta.url).href
const { base, digest } = await import(`${source}/base.ts`)
const { explain, measurer } = await import(`${source}/closure.ts`)
const { read, Unsupported } = await import(`${source}/lockGraph.ts`)

const ask = (specifiers: ReadonlyArray<string>, directory = "", host: ReadonlyArray<string> = []) => ({
  directories: [directory],
  specifiers,
  host,
  project: ""
})
const measure = (name: string, text: string) => measurer(read(name, text), digest, isBuiltin)

/** A small seeded generator, so a failure names the case that caused it. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
}

interface Model {
  packages: Record<string, { bytes: number; note?: string; needs: Array<[string, string, boolean]> }>
  roots: Record<string, string>
  tool: Record<string, string>
  linked: Record<string, string>
  /** npm only: a package the lockfile asks for but leaves out, as it does with skipped peers. */
  gone?: string | undefined
}

const model = (next: () => number): Model => {
  const pick = <A>(from: ReadonlyArray<A>): A => from[Math.floor(next() * from.length)]!
  const names = ["a", "b", "@s/c", "d", "e", "@s/f", "g"]
  const made: Model = { packages: {}, roots: {}, tool: {}, linked: {}, ...(next() < 0.3 ? { gone: "e" } : {}) }
  for (const name of names) {
    for (const version of next() < 0.4 ? ["1.0.0", "2.0.0(d@1.0.0)"] : ["1.0.0"]) {
      made.packages[`${name}@${version}`] = { bytes: Math.floor(next() * 3), needs: [] }
    }
  }
  const ids = Object.keys(made.packages)
  for (const entry of Object.values(made.packages)) {
    for (const name of names) {
      if (next() > 0.25) continue
      const own = ids.filter((id) => id.startsWith(`${name}@`))
      // Sometimes an alias: `name` loads another package entirely.
      entry.needs.push(next() < 0.1 ? [name, pick(ids), false] : [name, pick(own).slice(name.length + 1), next() < 0.2])
    }
  }
  const versionOf = (name: string) => pick(ids.filter((id) => id.startsWith(`${name}@`))).slice(name.length + 1)
  for (const [group, share] of [
    ["roots", 0.5],
    ["tool", 0.3],
    ["linked", 0.4]
  ] as const) {
    for (const name of names) if (next() < share) made[group][name] = versionOf(name)
  }
  return made
}

const mutate = (from: Model, next: () => number): Model => {
  const made: Model = structuredClone(from)
  const ids = Object.keys(made.packages)
  const entry = made.packages[ids[Math.floor(next() * ids.length)]!]!
  const kind = Math.floor(next() * 6)
  if (kind === 0) entry.bytes += 10
  if (kind === 1) entry.note = "deprecated since then"
  if (kind === 2) entry.needs = entry.needs.slice(1)
  if (kind === 3) entry.needs = [...entry.needs.filter(([name]) => name !== "g"), ["g", "1.0.0", false]]
  if (kind === 4) delete made.tool[Object.keys(made.tool)[0] ?? ""]
  if (kind === 5) made.gone = made.gone === undefined ? "e" : undefined
  return made
}

const quoted = (key: string) => (/^@/.test(key) ? `'${key}'` : key)
const asPnpm = ({ linked, packages: found, roots, tool }: Model): string => {
  const group = (label: string, entries: Record<string, string>) =>
    Object.keys(entries).length === 0
      ? ""
      : `    ${label}:\n` +
        Object.entries(entries)
          .map(
            ([name, version]) => `      ${quoted(name)}:\n        specifier: '*'\n        version: ${quoted(version)}\n`
          )
          .join("")
  const bare = new Map(Object.entries(found).map(([id, entry]) => [id.replace(/\(.*$/, ""), entry]))
  const needs = (label: string, entries: Model["packages"][string]["needs"]) =>
    entries.length === 0
      ? ""
      : `    ${label}:\n` + entries.map(([name, version]) => `      ${quoted(name)}: ${quoted(version)}\n`).join("")
  return `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n${group("dependencies", { ...roots, lib: "link:packages/lib" })}${group(
    "devDependencies",
    tool
  )}\n  packages/lib:\n${group("dependencies", linked) || "    {}\n".slice(8)}\npackages:\n${[...bare]
    .map(
      ([id, entry]) =>
        `\n  ${quoted(id)}:\n    resolution: {integrity: sha512-${id}-${entry.bytes}}\n${entry.note ? `    deprecated: ${entry.note}\n` : ""}`
    )
    .join("")}\nsnapshots:\n${Object.entries(found)
    .map(([id, entry]) =>
      entry.needs.length === 0
        ? `\n  ${quoted(id)}: {}\n`
        : `\n  ${quoted(id)}:\n${needs(
            "dependencies",
            entry.needs.filter((need) => !need[2])
          )}${needs(
            "optionalDependencies",
            entry.needs.filter((need) => need[2])
          )}`
    )
    .join("")}`
}

/** Hoists one version of each package and nests the rest under whoever needs it. */
const asNpm = (from: Model): string => {
  const entries: Record<string, unknown> = {
    "": { name: "project", dependencies: { ...from.roots, lib: "*" }, devDependencies: from.tool },
    "node_modules/lib": { resolved: "packages/lib", link: true },
    "packages/lib": { version: "0.0.0", dependencies: from.linked }
  }
  const entry = (id: string) => {
    const { bytes, needs, note } = from.packages[id]!
    const list = (optional: boolean) =>
      Object.fromEntries(needs.filter((need) => need[2] === optional).map(([name]) => [name, "*"]))
    const version = id.slice(id.indexOf("@", 1) + 1).replace(/\(.*$/, "")
    return {
      version,
      integrity: `sha512-${id}-${bytes}`,
      deprecated: note,
      dependencies: list(false),
      optionalDependencies: list(true)
    }
  }
  for (const id of Object.keys(from.packages)) {
    const name = id.slice(0, id.indexOf("@", 1))
    if (name === from.gone) continue
    if (!(`node_modules/${name}` in entries)) entries[`node_modules/${name}`] = entry(id)
    else entries[`node_modules/a/node_modules/${name}`] = entry(id)
  }
  return JSON.stringify({ lockfileVersion: 3, packages: entries })
}

for (const [format, write, file, reach] of [
  [
    "pnpm",
    asPnpm,
    "pnpm-lock.yaml",
    (text: string, names: ReadonlyArray<string>) => pnpmReach(parseYaml(text), { directory: ".", names })
  ],
  [
    "npm",
    asNpm,
    "package-lock.json",
    (text: string, names: ReadonlyArray<string>) => npmReach(JSON.parse(text), { directory: "", names })
  ]
] as const) {
  test(`${format}: 1500 random changes move an identity exactly when the reference says so`, () => {
    let moved = 0
    let kept = 0
    for (let seed = 0; seed < 1500; seed++) {
      const next = random(seed)
      const before = model(next)
      const after = mutate(before, next)
      const names = [
        "lib",
        ...Object.keys(before.roots)
          .filter((name) => name !== "e")
          .slice(0, Math.floor(next() * 3))
      ]
      const [old, now] = [write(before), write(after)]
      const same = reach(old, names).text === reach(now, names).text
      const [was, is] = [measure(file, old)(ask(names)), measure(file, now)(ask(names))]
      assert.equal(was.digest === is.digest, same, `seed ${seed}`)
      assert.equal(explain(was, is).length > 0, !same, `seed ${seed} explains itself`)
      if (same) kept++
      else moved++
    }
    // Both answers have to occur often, or agreement would prove nothing.
    assert.ok(moved > 200 && kept > 200, `${moved} moved, ${kept} kept`)
  })
}

const real = readFileSync(join(base, "pnpm-lock.yaml"), "utf8")
const flowDirectory = ".smithers/flows"
const realNames = ["effect", "@smthrs/flow", "@smthrs/cli"]

test("the real lockfile: changing one package moves the identity exactly when it is reachable", () => {
  const reached = pnpmReach(parseYaml(real), { directory: flowDirectory, names: realNames }).ids
  const before = measure("pnpm-lock.yaml", real)(ask(realNames, flowDirectory))
  assert.equal(Object.keys(before.entries).length, reached.size)
  const integrity = /^ {2}(\S.*):\n {4}resolution: \{integrity: (\S+?)[,}]/gm
  const listed = [...real.matchAll(integrity)].map(([, key, hash]) => ({ id: key!.replaceAll("'", ""), hash: hash! }))
  assert.ok(listed.length > 2000)
  const inside = new Set([...reached].map((id) => id.replace(/\(.*$/, "")))
  const next = random(4389)
  const sample = (wanted: boolean) =>
    listed
      .filter(({ id }) => inside.has(id) === wanted)
      .sort(() => next() - 0.5)
      .slice(0, 12)
  for (const [wanted, picked] of [
    [true, sample(true)],
    [false, sample(false)]
  ] as const) {
    assert.ok(picked.length >= 10)
    for (const { hash, id } of picked) {
      const after = measure(
        "pnpm-lock.yaml",
        real.replace(hash, `${hash.slice(0, -6)}moved=`)
      )(ask(realNames, flowDirectory))
      assert.equal(after.digest !== before.digest, wanted, id)
      if (wanted) assert.equal(explain(before, after)[0]!.name, id.slice(0, id.indexOf("@", 1)))
    }
  }
})

const lock = pnpmLock(packages)
const refuses = (text: string, query = ask(["effect"]), name = "pnpm-lock.yaml") =>
  assert.throws(() => measure(name, text)(query), Unsupported)

test("whatever the reader does not model is refused, never guessed", () => {
  measure("pnpm-lock.yaml", lock)(ask(["effect"]))
  refuses(lock.replace("'9.0'", "'10.0'"))
  refuses(`${lock}\nresolutions:\n  effect: 1\n`)
  refuses(`---\n${lock}`)
  refuses(lock.replaceAll("\n", "\r\n"))
  refuses(lock.replace("    dependencies:\n      deep-kit: 2.0.0", "    bundled:\n      deep-kit: 2.0.0"))
  refuses(lock.replace("deep-kit: 2.0.0", "deep-kit: &anchor 2.0.0"))
  refuses(lock.replace("      deep-kit: 2.0.0", "      deep-kit: 9.9.9"))
  refuses(lock, ask(["paint-kit"]))
  refuses(lock, ask(["effect"], "../elsewhere"))
  refuses("effect@4.1.1:\n", ask(["effect"]), "yarn.lock")
  refuses("{}", ask(["effect"]), "package-lock.json")
  refuses("not json", ask(["effect"]), "package-lock.json")
})

test("an import the lockfile knows nothing about is named, not hidden", () => {
  const found = measure("pnpm-lock.yaml", lock)(ask(["node:fs", "effect/Schema", "bun:sqlite", "global-host"]))
  assert.deepEqual(found.external, ["bun:sqlite", "global-host"])
  assert.deepEqual(found.roots, ["effect@4.1.1"])
})

test("a package this platform skipped comes from the committed lockfile", () => {
  const partial = pnpmLock(packages, { skip: ["deep-kit-mac"] })
  const whole = measure("pnpm-lock.yaml", lock)(ask(["effect"])).digest
  const installed = read("lock.yaml", partial)
  assert.notEqual(measurer(installed, digest, isBuiltin)(ask(["effect"])).digest, whole)
  assert.equal(
    measurer(installed, digest, isBuiltin, () => read("pnpm-lock.yaml", lock))(ask(["effect"])).digest,
    whole
  )
})
