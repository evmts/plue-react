/** One run, two hosts that share nothing: `node demo.ts`. */
import * as Option from "effect/Option"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { open, until } from "./test/fixtures/host.ts"
import * as Release from "./test/fixtures/release.ts"

const directory = mkdtempSync(join(process.env["HANDOFF_TMP"] ?? tmpdir(), "handoff-demo-"))
const laptop = open({ directory, name: "laptop", stepMs: 300 })
const cloud = open({ directory, name: "cloud", stepMs: 300 })
const lines = () => Release.effectsOf(`${directory}/effects.log`).filter((line) => line.phase === "begin")
const say = (text: string) => console.log(text)

const to = await cloud.move((handoff) => handoff.address)
say("laptop  starts the release")
const caller = laptop.execute(Release.Release, "release-7")
await until("the second step", () => lines().length === 2)

say("laptop  is about to close, so it sends the run to the cloud")
const left = await laptop.move((handoff) => handoff.depart({ runId: "release-7", to, label: "cloud" }))
say(`        left after ${lines().length} steps as a ${(left.bytes / 1024).toFixed(1)} KB message, none interrupted: ${left.interrupted === 0}`)
await caller
const receipt = await cloud.move((handoff) => handoff.adopt(left.capsule, { digest: left.digest, from: "laptop" }))
say(`cloud   ${receipt.state} it`)

const refused = await laptop.execute(Release.Release, "release-7")
const whereabouts = await laptop.move((handoff) => handoff.whereabouts("release-7"))
say(`laptop  tries to run it again: ${refused._tag}; its record says ${Option.isSome(whereabouts) ? `${whereabouts.value.state} to ${whereabouts.value.peer}` : "nothing"}`)
await laptop.close()
say("laptop  is off")

const exit = await cloud.execute(Release.Release, "release-7")
say(`cloud   finishes: ${exit._tag === "Success" ? exit.value : "failed"}`)
for (const { host, step } of lines()) say(`        ${step.padEnd(9)}ran on ${host}`)
await cloud.close()
