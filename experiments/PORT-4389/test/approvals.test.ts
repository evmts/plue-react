import assert from "node:assert/strict"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "node:test"
import { change, packages, pnpmLock, project, write } from "./project.ts"
import { scenarios } from "./scenarios.ts"

const source = process.env.CANDIDATE ?? new URL("../src", import.meta.url).href
const { describe, open } = await import(`${source}/approvals.ts`)
const { Effect, ExecutionSnapshot, platform, registryModules } = await import(`${source}/base.ts`)
const run = (effect: any): Promise<any> => Effect.runPromise(effect.pipe(Effect.provide(platform)))

const start = { "pnpm-lock.yaml": pnpmLock(packages) }
const lock = (installed: typeof packages) => ({ "pnpm-lock.yaml": pnpmLock(installed) })
const yarn = "Yarn, which the reader does not model, linter bumped"

for (const { after, before, changed, name, nested } of scenarios) {
  test(`per flow: ${name}`, async () => {
    const { root, top } = await project(registryModules, before, nested)
    const opened = await run(open({ root, policy: "flow" }))
    const nightly = await run(opened.approve("nightly"))
    const report = await run(opened.approve("report"))
    await write(root, { ".smithers/flows/nightly/helper.ts": "export const priority: number = 9\n" })
    await write(top, after)
    for (const [flow, digest] of [
      ["nightly", nightly],
      ["report", report]
    ] as const) {
      const answer = await run(opened.resume(digest))
      const refused = changed.includes(flow) || name === yarn
      assert.equal(answer._tag, refused ? "Refused" : "Resumed", flow)
      if (!refused) assert.equal(answer.priority, 7, "the approved helper runs, not the edited one")
      if (refused) assert.equal(answer.code, "lockfile_changed")
      if (changed.includes(flow)) assert.ok(answer.changes.length > 0, "a refusal names its cause")
    }
  })
}

/** The baseline must fail where the README says it fails, or the comparison is empty. */
const today = async (name: string) => {
  const { after, before, nested } = scenarios.find((scenario) => scenario.name === name)!
  const { root, top } = await project(registryModules, before, nested)
  const opened = await run(open({ root, policy: "today" }))
  const digest = await run(opened.approve("nightly"))
  await write(top, after)
  return (await run(opened.resume(digest)))._tag
}

test("control: today refuses an approval after an unrelated bump", async () => {
  assert.equal(await today("a linter is bumped"), "Refused")
  assert.equal(await today("only the typed version ranges change"), "Refused")
})

test("control: today resumes over a changed effect in two situations", async () => {
  assert.equal(await today("a pulled lockfile is installed after approval"), "Resumed")
  assert.equal(await today("a lockfile above the project, effect bumped"), "Resumed")
  assert.equal(await today("effect is bumped"), "Refused")
})

test("today's identity is reproduced exactly when the reader declines a lockfile", async () => {
  const { root } = await project(registryModules, { "yarn.lock": "effect@4.1.1:\n" })
  const digests = async (policy: string) =>
    (await run((await run(open({ root, policy }))).flows)).map((flow: any) => flow.digest)
  assert.deepEqual(await digests("flow"), await digests("today"))
})

test("a flow that computes which module it loads keeps the whole lockfile", async () => {
  const { root } = await project(registryModules, start)
  const file = join(root, ".smithers/flows/nightly/flow.ts")
  await writeFile(file, `${await readFile(file, "utf8")}\nexport const pick = (name: string) => import(name)\n`)
  const [nightly, report] = await run((await run(open({ root, policy: "flow" }))).flows)
  assert.equal(nightly.measured.reason, "the flow computes which module it loads")
  assert.equal(report.measured._tag, "Closure")
})

test("a flow that may run commands keeps the whole lockfile", async () => {
  const { root } = await project(registryModules, start)
  const file = join(root, ".smithers/flows/nightly/flow.ts")
  const written = await readFile(file, "utf8")
  const nightly = async () => (await run((await run(open({ root, policy: "flow" }))).flows))[0].measured
  assert.equal((await nightly())._tag, "Closure")
  for (const capability of ["proc:spawn:pnpm", "*", "bash", "deploy:rollout:site"]) {
    await writeFile(file, written.replace("capabilities: []", `capabilities: ["${capability}"]`))
    assert.equal((await nightly()).reason, "the flow may run commands", capability)
  }
  await writeFile(file, `import "node:child_process"\n${written}`)
  assert.equal((await nightly()).reason, "the flow may run commands")
  await writeFile(file, written.replace("capabilities: []", 'capabilities: ["fs:read:**", "net:get:**"]'))
  assert.equal((await nightly())._tag, "Closure")
})

test("a tampered receipt cannot revive an approval", async () => {
  const { root } = await project(registryModules, start)
  const opened = await run(open({ root, policy: "flow" }))
  const digest = await run(opened.approve("report"))
  await write(root, lock(change(packages, "yaml", { version: "2.9.2" })))
  const file = join(root, ".flows/dependencies", `${digest}.json`)
  const receipt = JSON.parse(await readFile(file, "utf8"))
  // Claim the flow never loaded yaml.
  receipt.query.specifiers = receipt.query.specifiers.filter((name: string) => name !== "yaml")
  await writeFile(file, JSON.stringify(receipt))
  assert.equal((await run(opened.resume(digest)))._tag, "Refused")
})

test("a damaged source snapshot is still refused by the original's checks", async () => {
  const { root } = await project(registryModules, start)
  const opened = await run(open({ root, policy: "flow" }))
  const digest = await run(opened.approve("nightly"))
  const objects = join(root, ".flows/objects")
  for (const entry of await readdir(objects, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name)
    if (!entry.isFile()) continue
    const contents = await readFile(file, "utf8")
    if (contents.startsWith("export const priority")) await writeFile(file, contents.replace("7", "8"))
  }
  assert.equal((await run(opened.resume(digest))).code, "corrupt")
})

test("a pull request's lockfile lists the flows it would stop, and why", async () => {
  const { root } = await project(registryModules, start)
  const opened = await run(open({ root, policy: "flow" }))
  const next = change(change(packages, "yaml", { version: "2.9.2" }), "lint-kit", { version: "10.0.0" })
  const listed = await run(opened.impact("pnpm-lock.yaml", new TextEncoder().encode(pnpmLock(next))))
  assert.deepEqual(
    listed.map((flow: any) => [flow.name, flow.affected, flow.changes.map(describe)]),
    [
      ["nightly", false, []],
      ["report", true, ["yaml 2.9.1 -> 2.9.2, imported directly"]]
    ]
  )
})

test("the original still hashes the lockfiles this slice stands in for", async () => {
  // Guards the comparison itself: if the original's list grows, the stand-in must too.
  const { root } = await project(registryModules, {})
  const measure = () => run(ExecutionSnapshot.measureLockfiles(root))
  const seen = new Set([await measure()])
  const { lockfiles } = await import(`${source}/dependencies.ts`)
  for (const name of lockfiles) {
    await write(root, { [name]: "x" })
    seen.add(await measure())
  }
  assert.equal(seen.size, lockfiles.length + 1)
})
