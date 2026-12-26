/** The three stacks behind one call. */
import { join } from "node:path"
import * as Candidate from "../src/engine.ts"
import * as Improved from "../src/improved.ts"
import { file } from "../src/journal.ts"
import * as Original from "../src/original.ts"
import type { Scenario, StackName } from "./scenarios.ts"
import type { World } from "./world.ts"

/** Runs one phase of a scenario on one stack, picking up whatever the world's journal already holds. */
export const run = async (stack: StackName, scenario: Scenario, world: World, phase: 0 | 1): Promise<string> => {
  const change = phase === 1 ? scenario.then : undefined
  const goal = change?.goal ?? scenario.goal
  const tools = world.tools({ ...scenario.tools, ...change?.tools })
  const author = world.model((context) => scenario.author(context, stack), scenario.modelMs)
  const path = join(world.dir, "journal.jsonl")
  const revise = phase === 1
  if (stack !== "candidate") {
    return (await (stack === "original" ? Original : Improved).run({ goal, tools, author, path, revise }))._tag
  }
  const journal = file(path)
  try {
    return (await Candidate.run({ goal, tools, author, journal, revise, authorize: () => "allow" }))._tag
  } finally {
    journal.close()
  }
}
