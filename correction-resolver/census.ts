/** Checks each hand-read public supersession against a source checkout: `census.ts <checkout>`. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import census from "./public-census.json" with { type: "json" }

interface Edge {
  readonly from: string
  readonly to: string
  /** Text at the old record that names its successor, or null. */
  readonly oldQuote: string | null
  /** Text at the successor that names the old record, or null. */
  readonly newQuote: string | null
  /** Contradicting text from both records, needed when neither names the other. */
  readonly evidence?: ReadonlyArray<{ readonly file: string; readonly quote: string }>
}
const edges: ReadonlyArray<Edge> = census.edges

const flat = (text: string): string => text.replace(/\s+/g, " ")

/** Throws on the first quote missing from the checkout, then counts where the links are written. */
export const verifyCensus = (read: (file: string) => string) => {
  const quoted = (file: string, quote: string): void => {
    if (!flat(read(file)).includes(flat(quote))) throw new Error(`${file} does not contain: ${quote}`)
  }
  const count = { total: 0, atOldRecord: 0, atSuccessorOnly: 0, undeclared: 0 }
  for (const edge of edges) {
    if (edge.oldQuote !== null) quoted(edge.from, edge.oldQuote)
    if (edge.newQuote !== null) quoted(edge.to, edge.newQuote)
    if (edge.oldQuote === null && edge.newQuote === null) {
      if (edge.evidence === undefined) throw new Error(`${edge.from} > ${edge.to} has no evidence`)
      for (const { file, quote } of edge.evidence) quoted(file, quote)
      count.undeclared++
    } else if (edge.oldQuote === null) count.atSuccessorOnly++
    else count.atOldRecord++
    count.total++
  }
  return count
}

if (import.meta.main) {
  const root = process.argv[2]
  if (root === undefined) throw new Error("usage: census.ts <checkout>")
  const count = verifyCensus((file) => readFileSync(join(root, census.directory, file), "utf8"))
  process.stdout.write(`${JSON.stringify(count)}\n`)
}
