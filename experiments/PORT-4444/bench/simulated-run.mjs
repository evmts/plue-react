/**
 * Stands in for `lib/fullbench-instance.sh`: one instance, one arm, four ledger
 * rows, no model, no container. The hidden truth comes from the environment:
 * SIM_RIG, SIM_SEED and SIM_EFFECT (the JSON effect `world.mjs` documents).
 */
import { appendFileSync } from "node:fs"
import { basename, join } from "node:path"
import { attempts, ledgerRows, openRig } from "../lib/ledger.mjs"
import { recordedLanes, RIG } from "../lib/recorded.mjs"
import { history, makeWorld } from "./world.mjs"

const { FB_DIR, SIM_EFFECT = "{}", SIM_RIG = RIG, SIM_SEED = "1" } = process.env
const id = process.argv[2]
const arm = basename(FB_DIR)
const manifest = join(FB_DIR, "manifest.jsonl")
const rig = await openRig(SIM_RIG)
const turn = attempts(rig.readRows(manifest).rows, rig.attemptUsd).get(id)?.length ?? 0

const world = makeWorld(history(recordedLanes(SIM_RIG)), JSON.parse(SIM_EFFECT), SIM_SEED, `${arm}/${id}/${turn}`)
for (const row of ledgerRows(id, world.run(arm, id, 0))) appendFileSync(manifest, `${JSON.stringify(row)}\n`)
