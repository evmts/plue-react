/**
 * Edits no release makes at once, done to every file of a checkout.
 *
 *     node bench/storm.ts <checkout> [--seed 1]
 *
 * The first three storms leave every fact true, so facts should stay. The
 * last two are negative controls: they make every judged fact false or remove
 * it, so not one may stay.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { capture, check } from "../src/evidence.ts"
import { checkout } from "../src/files.ts"
import { type Claim, extract, read, walk } from "./claims.ts"

const root = resolve(process.argv[2]!)
const at = process.argv.indexOf("--seed")
const claims = extract(read(root), { perKind: 400, seed: at < 0 ? 1 : Number(process.argv[at + 1]) })
const code = (path: string) => /\.[cm]?tsx?$/.test(path)

const reformat = (path: string, text: string) =>
  text.split("\n").map((line) => {
    const indent = /^ */.exec(line)![0].length
    const body = line.slice(indent)
    const quotes = code(path) && !/['`\\]/.test(body) ? body.replaceAll("\"", "'") : body
    return "\t".repeat(Math.ceil(indent / 2)) + quotes
  }).join("\r\n")
/** Far enough that no `field1` becomes the `field2` another fact is about. */
const renumber = (text: string) =>
  text.replace(/\d+(?:_\d+)*/g, (digits) => String(Number(digits.replaceAll("_", "")) + 1_000))
/** Numbers a renumbering must have made false. A name with a digit in it is simply gone. */
const counted = (claim: Claim) => /\d/.test(claim.value)

const storms: Record<string, {
  readonly path?: (path: string) => string
  readonly text?: (path: string, text: string) => string
  readonly judged?: (claim: Claim) => boolean
  readonly expected: string
}> = {
  "every file re-indented, requoted, CRLF": { text: reformat, expected: "stay" },
  "every file moved": { path: (path) => `moved/${path}`, expected: "stay" },
  "both": { path: (path) => `moved/${path}`, text: reformat, expected: "stay" },
  "control: every number raised by 1,000": {
    text: (_, text) => renumber(text),
    judged: counted,
    expected: "none stay"
  },
  "control: every file emptied": { text: () => "", expected: "none stay" }
}

const table: Record<string, Record<string, string | number>> = {}
let failed = false
for (const [name, { expected, judged, path: move, text: edit }] of Object.entries(storms)) {
  const after = mkdtempSync(join(tmpdir(), "grounded-storm-"))
  for (const path of walk(root, (path) => code(path) || path.endsWith("package.json"))) {
    const to = join(after, move?.(path) ?? path)
    mkdirSync(dirname(to), { recursive: true })
    const source = readFileSync(join(root, path), "utf8")
    writeFileSync(to, edit?.(path, source) ?? source)
  }
  const [old, now] = [checkout(root), checkout(after)]
  const count = { facts: 0, stay: 0, "rewritten right": 0, "rewritten wrong": 0, shown: 0, silent: 0 }
  for (const claim of claims.filter(judged ?? (() => true))) {
    const verdict = check(claim.text, capture(claim.text, claim.evidence, old), now)
    count.facts++
    if (expected === "none stay" && verdict.status === "current") console.log("stayed:", claim.text, verdict.path)
    if (verdict.status === "current") count.stay++
    else if (verdict.status !== "changed") count.silent++
    else if (verdict.text === undefined) count.shown++
    else if (verdict.text === renumber(claim.text)) count["rewritten right"]++
    else count["rewritten wrong"]++
  }
  if (expected === "none stay" && count.stay > 0) failed = true
  table[name] = { expected, ...count }
  now.close()
}
console.table(table)
process.exitCode = failed ? 1 : 0
