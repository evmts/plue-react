/**
 * The package as it is today, imported from the repository and never copied.
 * `SMITHERS_BASE` names another checkout; without it, the one this experiment
 * sits in.
 */
import { createRequire } from "node:module"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { NextBoundary } from "../src/Matcher.ts"

const root = process.env["SMITHERS_BASE"] ?? fileURLToPath(new URL("../../../", import.meta.url))
const home = join(root, "packages/smithers/agent/triggers")
const resolve = createRequire(join(home, "package.json")).resolve
/** The packages are untyped here on purpose: the experiment type-checks without an installed workspace. */
type Loaded = any
const load = (name: string): Promise<Loaded> => import(pathToFileURL(resolve(name)).href)

export const Triggers: Loaded = await import(pathToFileURL(join(home, "src/index.ts")).href)
export const Effect: Loaded = await load("effect/Effect")
export const Layer: Loaded = await load("effect/Layer")
export const Redacted: Loaded = await load("effect/Redacted")
export const Schema: Loaded = await load("effect/Schema")
export const TestClock: Loaded = (await load("effect/testing")).TestClock
export const DurableWriter: Loaded = await load("@smthrs/database/DurableWriter")
export const NodeDatabase: Loaded = await load("@smthrs/database/node/NodeDatabase")
export const Channels: Loaded = await load("@smthrs/control/Channels")
export const Control: Loaded = await load("@smthrs/control/Control")

/** The package's own calendar, zones and daylight saving included. */
export const next: NextBoundary = (() => {
  const parsed = new Map<string, Loaded>()
  return (cron: string, timezone: string, after: number): number => {
    const name = `${timezone} ${cron}`
    let schedule = parsed.get(name)
    if (schedule === undefined) {
      schedule = Effect.runSync(Triggers.Cron.parse(cron, timezone))
      parsed.set(name, schedule)
    }
    return Effect.runSync(Triggers.Cron.next(schedule, new Date(after))).getTime()
  }
})()
