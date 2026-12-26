/**
 * One life of a run, in its own process so it can be killed for real.
 * `node bench/life.ts <stack> <scenario index> <dir>` picks the run up from
 * whatever its journal holds and exits when it is done.
 */
import { scenarios, type StackName } from "./scenarios.ts"
import { run } from "./stacks.ts"
import { open } from "./world.ts"

const [stack, index, dir] = process.argv.slice(2)
const scenario = scenarios[Number(index)]!
process.stdout.write(`${await run(stack as StackName, scenario, open(dir!), 0)}\n`)
