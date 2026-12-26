/**
 * How well `Stranded` names what an edit leaves behind, judged by TypeScript.
 *
 * For each sampled exported definition it plays the edit an agent makes when
 * it renames the definition and its uses inside one file and stops there.
 * TypeScript's own `findReferences` says which other files that breaks. The
 * radar sees only the two texts and the tree. Nothing is written.
 *
 * TypeScript holds every file it loads in memory, so it is given one group of
 * packages at a time, and only files in that group are judged.
 *
 *   node bench/accuracy.ts [tune|held] [samples] [seed] [directory TypeScript loads]
 */
import { readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { effect, repository, require } from "../src/base.ts"
import * as IndexedSearch from "../src/IndexedSearch.ts"
import { definitions, make } from "../src/Stranded.ts"
import { random, services } from "../test/support.ts"
import { at } from "./measure.ts"

const ts = require("typescript") as typeof import("typescript")
const { Effect } = effect
const [part = "held", samples = "80", seed = "4392", loads = "packages/smithers/flows"] = process.argv.slice(2)
const root = repository.replace(/\/$/, "")
const scope = join(root, loads)
// The rules were written against these packages. The rest were not looked at.
const tuned = /packages\/smithers\/agent\/(?:std|harness)\//

const index = IndexedSearch.makeIndex(services)
const listing = await Effect.runPromise(
  IndexedSearch.driven(index.look({ root: scope, hidden: true, globs: ["*.ts", "*.tsx"] }))
)
const program = listing.files
const inProgram = new Set(program)
const started = performance.now()
// A new version of one file is a new program and checker over the same parsed files, which frees the old checker.
let generation = 0
const host: import("typescript").LanguageServiceHost = {
  getCompilationSettings: () => ({
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    allowImportingTsExtensions: true,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    types: []
  }),
  getScriptFileNames: () => [...program],
  getScriptVersion: (file) => file === program[0] ? String(generation) : "0",
  getScriptSnapshot: (file) => {
    const text = ts.sys.readFile(file)
    return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text)
  },
  getCurrentDirectory: () => root,
  getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
  fileExists: ts.sys.fileExists,
  readFile: ts.sys.readFile,
  readDirectory: ts.sys.readDirectory,
  directoryExists: ts.sys.directoryExists,
  getDirectories: ts.sys.getDirectories,
  realpath: (path) => ts.sys.realpath?.(path) ?? path
}
const service = ts.createLanguageService(host)
service.getProgram()
const loaded = performance.now() - started
const heap = (): number => process.memoryUsage().heapUsed
const parsed = heap()

interface Sample {
  readonly file: string
  readonly name: string
  /** Every place the file declares the name: the edit renames a type and a value that share it. */
  readonly at: Array<number>
  readonly kind: "top" | "member"
}
const candidates: Array<Sample> = []
for (const file of program) {
  if (tuned.test(file) !== (part === "tune") || file.endsWith(".d.ts")) continue
  const source = service.getProgram()!.getSourceFile(file)
  if (source === undefined) continue
  const exported = (node: import("typescript").Node): boolean =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false)
  const push = (name: import("typescript").Node | undefined, kind: Sample["kind"]): void => {
    if (name === undefined || !ts.isIdentifier(name) || name.text.length < 3) return
    const same = candidates.findLast((sample) => sample.file === file && sample.name === name.text)
    if (same === undefined) candidates.push({ file, name: name.text, at: [name.getStart(source)], kind })
    else same.at.push(name.getStart(source))
  }
  for (const statement of source.statements) {
    if (!exported(statement)) continue
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) push(declaration.name, "top")
    } else if (
      ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement)
    ) {
      push(statement.name, "top")
      if (ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement)) {
        for (const child of statement.members) push(child.name, "member")
      }
    }
  }
}
const next = random(Number(seed))
const chosen: Array<Sample> = []
for (const kind of ["top", "member"] as const) {
  const pool = candidates.filter((sample) => sample.kind === kind)
  const wanted = Math.round(Number(samples) * (kind === "top" ? 0.75 : 0.25))
  while (chosen.filter((sample) => sample.kind === kind).length < wanted && pool.length > 0) {
    chosen.push(pool.splice(Math.floor(next() * pool.length), 1)[0]!)
  }
}

// Shuffled, so a run that meets its time limit still judged an even sample.
for (let at = chosen.length - 1; at > 0; at--) {
  const other = Math.floor(next() * (at + 1))
  ;[chosen[at], chosen[other]] = [chosen[other]!, chosen[at]!]
}
const LIMIT_MS = 480_000

const radar = make(services, index, root)
await Effect.runPromise(radar.after(join(root, "none.ts"), "export const nothingAtAll = 1\n", ""))
const nothing = { edits: 0, exact: 0, hit: 0, missed: 0, wrong: 0, strands: 0, caught: 0, quiet: 0, alarms: 0 }
const tallies = new Map<string, typeof nothing>()
const outside = new Map<string, number>()
const missedWhy: Array<string> = []
const wrongWhy: Array<string> = []
const radarMs: Array<number> = []
const serverMs: Array<number> = []
for (const sample of chosen) {
  if (performance.now() > LIMIT_MS) {
    console.log("stopped at its time limit")
    break
  }
  if (heap() > parsed + 1.5e9) generation++
  const before = readFileSync(sample.file, "utf8")
  const spelled = new RegExp(`(?<![\\w$])${sample.name.replaceAll("$", "\\$")}(?![\\w$])`, "g")
  const now = before.replace(spelled, () => `${sample.name}Renamed`)
  let clock = performance.now()
  const references = sample.at.flatMap((at) => service.getReferencesAtPosition(sample.file, at) ?? [])
  serverMs.push(performance.now() - clock)
  const truth = new Set(
    references.map((reference) => reference.fileName).filter((file) => file !== sample.file && inProgram.has(file))
  )
  clock = performance.now()
  const stranded = await Effect.runPromise(radar.after(sample.file, before, now))
  radarMs.push(performance.now() - clock)
  const every = stranded.filter((entry) => entry.name === sample.name).flatMap((entry) => entry.all)
    .filter((file) => file !== sample.file)
  const said = new Set(every.filter((file) => inProgram.has(file)))
  for (const file of every) {
    if (!inProgram.has(file)) {
      const extension = file.slice(file.lastIndexOf("."))
      outside.set(extension, (outside.get(extension) ?? 0) + 1)
    }
  }
  const tally = tallies.get(sample.kind) ?? { ...nothing }
  tally.edits++
  if (truth.size === said.size && [...truth].every((file) => said.has(file))) tally.exact++
  for (const file of truth) {
    if (said.has(file)) tally.hit++
    else {
      tally.missed++
      missedWhy.push(`${sample.kind} ${sample.name} ${relative(scope, sample.file)} -> ${relative(scope, file)}`)
    }
  }
  for (const file of said) {
    if (truth.has(file)) continue
    tally.wrong++
    wrongWhy.push(`${sample.kind} ${sample.name} ${relative(scope, sample.file)} -> ${relative(scope, file)}`)
  }
  if (truth.size > 0) {
    tally.strands++
    if ([...truth].some((file) => said.has(file))) tally.caught++
  } else {
    tally.quiet++
    if (said.size > 0) tally.alarms++
  }
  tallies.set(sample.kind, tally)
}
const share = (values: ReadonlyArray<number>, part: number): string => at(values, part).toFixed(0)
const percent = (part: number, whole: number): string => whole === 0 ? "n/a" : `${(100 * part / whole).toFixed(1)}%`
const show = Number(process.env["SHOW"] ?? 0)
if (show > 0) {
  console.log(`MISSED\n${missedWhy.slice(0, show).join("\n")}`)
  console.log(`WRONG\n${wrongWhy.slice(0, show).join("\n")}`)
}
for (const [kind, tally] of tallies) {
  console.log(JSON.stringify({
    part,
    loads,
    kind,
    edits: tally.edits,
    exactlyRight: percent(tally.exact, tally.edits),
    fileRecall: percent(tally.hit, tally.hit + tally.missed),
    filePrecision: percent(tally.hit, tally.hit + tally.wrong),
    files: { hit: tally.hit, missed: tally.missed, wrong: tally.wrong },
    editsThatStrand: tally.strands,
    ofThoseCaught: percent(tally.caught, tally.strands),
    editsThatStrandNothing: tally.quiet,
    ofThoseFalselyAlarmed: percent(tally.alarms, tally.quiet)
  }))
}
console.log(JSON.stringify({
  outsideTypeScript: Object.fromEntries(outside),
  radarMs: { median: share(radarMs, 0.5), p95: share(radarMs, 0.95) },
  typescript: {
    files: program.length,
    loadMs: loaded.toFixed(0),
    referencesMs: { median: share(serverMs, 0.5), p95: share(serverMs, 0.95), max: share(serverMs, 1) },
    rssMb: (process.memoryUsage().rss / 1e6).toFixed(0)
  }
}))
// Imported so a rule change that stops finding definitions fails here rather than reading as silence.
if (definitions("a.ts", "export const probe = 1").size !== 1) throw new Error("definitions() finds nothing")
