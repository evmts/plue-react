import { readFileSync } from "node:fs"
import { join } from "node:path"

interface CasCobuildFixtureJson {
  readonly sha256: string
  readonly casstore: ReadonlyArray<string>
  readonly cobuildlease: ReadonlyArray<string>
}

const raw = JSON.parse(
  readFileSync(join(import.meta.dirname, "cas-cobuild.json"), "utf8")
) as CasCobuildFixtureJson

// The generator breaks long numeric lists into lines for review. Each model specifies
// the order of its observations and the meaning of the numbers.
const decode = (rows: ReadonlyArray<string>): ReadonlyArray<number> => rows.join(" ").split(" ").map(Number)

export default {
  casstore: decode(raw.casstore),
  cobuildlease: decode(raw.cobuildlease)
}
