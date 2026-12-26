/** One of several hosts that edit and snapshot the same checkout. */
import * as fs from "node:fs"
import { join } from "node:path"
import { open, run } from "./support.ts"

const [root, name, rounds] = process.argv.slice(2) as [string, string, string]
const jj = open(root)
for (let round = 0; round < Number(rounds); round++) {
  fs.writeFileSync(join(root, `host-${name}`), `${round}`)
  await run(jj.snapshot())
}
