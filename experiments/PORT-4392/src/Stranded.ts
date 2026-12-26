/**
 * What an edit leaves behind.
 *
 * An edit that renames, moves or deletes a definition strands every use of it
 * in files the edit never touched. The radar lists what the old text defined
 * and the new text does not, asks the index which files may hold those
 * names, reads them, and keeps the uses that point back at the edited file.
 *
 * It reads text, not types, so it covers every language in the tree at once.
 * A use is reported only on evidence: an import that resolves to the edited
 * file, a reference to that file beside the name, or a name nothing else in
 * the tree defines. Everything weaker is a mention, or is left out.
 */
import { type Effect as Fx, effect, type Services } from "./base.ts"
import { driven } from "./IndexedSearch.ts"
import type { Need } from "./pattern.ts"
import type { TreeIndex } from "./TreeIndex.ts"

const { Context, Effect, FileSystem, Path } = effect

/** A use of a name whose definition the edit removed. */
export interface Use {
  readonly file: string
  readonly line: number
  readonly text: string
  /** More lines of the same file use the name. */
  readonly more: number
}
/** One removed name and the uses still standing. */
export interface Stranded {
  readonly name: string
  readonly uses: ReadonlyArray<Use>
  /** Files that only mention the name: prose, comments, recorded data, other languages. */
  readonly mentions: ReadonlyArray<string>
  /** Every file with a use, whether or not `uses` had room for its text. */
  readonly all: ReadonlyArray<string>
  /** Files that use a member of this name without a sign of whose member it is. Text cannot settle these. */
  readonly unattributed: number
}
/** `member` is a field or method, which other files reach through a value and never import. */
export type Kind = "top" | "member"

const MAX_NAMES = 32
const MAX_USES = 20
/** A name in more files than this is common property: only files that spell the edited one are read. */
const COMMON = 120
/** A member in more files than this says nothing about whose member it is. */
const COMMON_MEMBER = 24

const word = "[A-Za-z_$][\\w$]*"
const modifiers = "(?:(?:export|default|declare|public|private|protected|internal|static|final|abstract|async|open|" +
  "override|sealed|unsafe|inline|virtual|const|readonly|partial|data|pub(?:\\([^)]*\\))?|" +
  "extern(?:\\s+\"[^\"]*\")?)\\s+)*"
const keyword = "(?:function\\s*\\*?|class|interface|type|enum|const|let|var|val|def|fn|fun|func|struct|trait|mod|" +
  "module|namespace|object|record|union|macro_rules!|sub|protocol|message|service|rpc|static)"
const declared = new RegExp(`^(\\s*)(${modifiers})(${keyword})\\s+(?:\\([^)]*\\)\\s*)?(${word})`)
const member = new RegExp(
  `^\\s+((?:(?:public|private|protected|static|readonly|async|override|abstract|declare|get|set)\\s+)*)(${word})` +
    `\\s*(?:<[^>]*>)?(?:\\??:(?!:)|\\([^;]*\\)\\s*(?::[^{;]*)?\\{\\s*$)`
)
const control = new Set(
  ["if", "for", "while", "switch", "catch", "return", "function", "else", "do", "with", "case", "default"]
)
const typed =
  /^\s*(?:[\w<>[\],.*&:?]+\s+)+[*&]*([A-Za-z_]\w*)\s*\([^;=]*(?:\)\s*(?:const\s*)?(?:throws\s+[\w, .]+)?\{?\s*)?$/
const macro = /^\s*#\s*define\s+([A-Za-z_]\w*)/
const table = new RegExp(
  "^\\s*create\\s+(?:or\\s+replace\\s+)?(?:table|view|function|procedure|type)\\s+" +
    "(?:if\\s+not\\s+exists\\s+)?[\"`]?([A-Za-z_][\\w.]*)",
  "i"
)
const assigned = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/
const style = /^\s*\.([A-Za-z_][\w-]*)/
const key = /^\s*["']?([A-Za-z_][\w-]*)["']?\s*:/

/** Languages whose names only their own family can use. Every other file may be used from anywhere. */
const families: ReadonlyArray<ReadonlySet<string>> = [
  new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vibe", ".svelte", ".vue", ".astro"]),
  new Set([".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".m", ".mm"]),
  new Set([".java", ".kt", ".scala"]),
  new Set([".py", ".pyi"]),
  new Set([".go"]),
  new Set([".rs"])
]
const ecma = families[0]!
const curly = new Set([".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".m", ".mm", ".java"])
const assigns = new Set([".py", ".rb", ".env", ".sh", ".toml", ".ini", ".mk"])
const keyed = new Set([".json", ".yaml", ".yml"])
const prose = new Set([".md", ".mdx", ".txt", ".rst", ".adoc", ".html"])
const recorded = new Set([".csv", ".diff", ".patch", ".jsonl", ".snap", ".lock", ".svg", ".log", ".map"])

const extensionOf = (path: string): string => {
  const name = path.slice(path.lastIndexOf("/") + 1)
  if (/^\.env\b/.test(name)) return ".env"
  const dot = name.lastIndexOf(".")
  return dot < 0 ? "" : name.slice(dot)
}
/** Whether code in `other` could use a name `file` defines. */
const reaches = (file: string, other: string): boolean => {
  const from = extensionOf(file)
  const to = extensionOf(other)
  if (prose.has(to) || recorded.has(to)) return false
  const family = families.find((extensions) => extensions.has(from))
  return family === undefined || family.has(to)
}

/**
 * The names `text` defines that another file could use. A name an ECMAScript
 * module keeps to itself is left out; other languages have no such mark in
 * common.
 */
export const definitions = (path: string, text: string): ReadonlyMap<string, Kind> => {
  const extension = extensionOf(path)
  const names = new Map<string, Kind>()
  if (prose.has(extension) || recorded.has(extension)) return names
  const modular = ecma.has(extension)
  const add = (name: string | undefined, kind: Kind = "top"): void => {
    if (name === undefined || name.length < 3 || control.has(name) || names.get(name) === "top") return
    names.set(name, kind)
  }
  if (modular) {
    for (const list of text.matchAll(/\bexport\s*(?:type\s*)?\{([^}]*)\}(?!\s*from)/g)) {
      for (const part of list[1]!.split(",")) add(/([A-Za-z_$][\w$]*)\s*$/.exec(part)?.[1])
    }
  }
  for (const line of text.split("\n")) {
    if (line.length > 400) continue
    // `static int size(` declares `size`, so the C family's own shape is read first.
    const signature = curly.has(extension) ? typed.exec(line)?.[1] ?? macro.exec(line)?.[1] : undefined
    if (signature !== undefined) {
      add(signature)
      continue
    }
    const top = declared.exec(line)
    if (top !== null) {
      if (!modular) add(top[4], extension === ".py" && top[1] !== "" ? "member" : "top")
      else if (/\bexport\b/.test(top[2]!)) add(top[4])
      continue
    }
    if (modular) {
      const field = member.exec(line)
      if (field !== null && !/\bprivate\b/.test(field[1]!)) add(field[2], "member")
    } else if (assigns.has(extension)) add(assigned.exec(line)?.[1])
    else if (keyed.has(extension)) add(key.exec(line)?.[1])
    else if (extension === ".css" || extension === ".scss") add(style.exec(line)?.[1])
    else if (extension === ".sql") add(table.exec(line)?.[1])
  }
  return names
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")
const wordOf = (name: string): RegExp => new RegExp(`(?<![\\w$])${escaped(name)}(?![\\w$])`)
const comment = /^\s*(?:\/\/|\/?\*|#(?![\w[!])|--|<!--|;)/
const refers = /\b(?:import|from|require|include|use|using|mod|package|source|load|extends|href|src)\b/

/** How other files spell the edited one: its own name, or its directory's for an index file. */
const stemOf = (path: string): string => {
  const parts = path.split("/")
  const name = parts.at(-1)!.replace(/(?:\.d)?\.[^.]+$/, "")
  return /^(?:index|mod|lib|main|__init__)$/.test(name) ? parts.at(-2) ?? name : name
}
const bare = (path: string): string => path.replace(/(?:\.d)?\.[A-Za-z]+$/, "").replace(/\/index$/, "")

/** Where `text`, a file that may hold `name`, uses it, and whether it only talks about it. */
const reading = (text: string, name: string, code: boolean) => {
  const expression = wordOf(name)
  const uses: Array<{ readonly line: number; readonly text: string }> = []
  let mentioned = false
  let line = 1
  for (let start = 0; start < text.length;) {
    const at = text.indexOf(name, start)
    if (at < 0) break
    for (let next = text.indexOf("\n", start); next >= 0 && next < at; next = text.indexOf("\n", start)) {
      line++
      start = next + 1
    }
    const newline = text.indexOf("\n", at)
    const end = newline < 0 ? text.length : newline
    const source = text.slice(start, end)
    if (expression.test(source)) {
      if (!code || comment.test(source)) mentioned = true
      else uses.push({ line, text: source.trim().slice(0, 200) })
    }
    line++
    start = end + 1
  }
  return { uses, mentioned }
}

/** `module.name`, not `other.module.name`, though `...module.name` is one. */
const reached = (module: string, name: string): RegExp =>
  new RegExp(`(?<![\\w$]|(?<!\\.\\.)\\.)${escaped(module)}\\s*\\.\\s*${escaped(name)}(?![\\w$])`)

interface Imported {
  /** The name as its module exports it. `*` is the whole module. */
  readonly name: string
  readonly local: string
  readonly from: string
  /** `export … from`, which passes the name on. */
  readonly passed: boolean
}
const importing = /\b(import|export)\s+(?:type\s+)?([^;"'()=]*?)\s*\bfrom\s*["']([^"'\n]+)["']/g
/** The names an ECMAScript module imports or re-exports. */
const importsOf = (text: string): ReadonlyArray<Imported> => {
  const found: Array<Imported> = []
  for (const [, verb, clause, from] of text.matchAll(importing)) {
    const passed = verb === "export"
    const listed = /\{([^}]*)\}/.exec(clause!)?.[1]
    for (const part of listed?.split(",") ?? []) {
      const names = /^\s*(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(part)
      if (names !== null) found.push({ name: names[1]!, local: names[2] ?? names[1]!, from: from!, passed })
    }
    const whole = /\*(?:\s+as\s+([\w$]+))?/.exec(clause!)
    if (whole !== null) found.push({ name: "*", local: whole[1] ?? "*", from: from!, passed })
  }
  return found
}

export interface Radar {
  /** Compares two texts of `file`, `undefined` for a file that does not exist, and names what is stranded. */
  readonly after: (file: string, before: string | undefined, now: string | undefined) => Fx<ReadonlyArray<Stranded>>
  /** The uses still standing of `names`, which `file` no longer defines and now reads `now`. */
  readonly standing: (
    file: string,
    now: string | undefined,
    names: ReadonlyMap<string, Kind>
  ) => Fx<ReadonlyArray<Stranded>>
}

/** The definitions of `before` that `now` lacks. */
export const lost = (file: string, before: string | undefined, now: string | undefined): ReadonlyMap<string, Kind> => {
  const kept = now === undefined ? new Map() : definitions(file, now)
  return new Map([...definitions(file, before ?? "")].filter(([name]) => !kept.has(name)).slice(0, MAX_NAMES))
}

/** Watches the tree under `root`, hidden files included and ignored ones left out. */
export const make = (services: Services, index: TreeIndex, root: string): Radar => {
  const fileSystem = Context.get(services, FileSystem.FileSystem)
  const path = Context.get(services, Path.Path)
  const read = (file: string): Fx<string> =>
    fileSystem.readFile(file).pipe(
      Effect.map((bytes) => new TextDecoder().decode(bytes)),
      Effect.orElseSucceed(() => "")
    )
  /** The nearest package above `file`, by the name other packages import and by its directory. */
  const packageOf = (file: string): Fx<{ readonly name: string; readonly directory: string } | undefined> =>
    Effect.gen(function*() {
      for (let directory = path.dirname(file); directory.length >= root.length; directory = path.dirname(directory)) {
        const name = /"name"\s*:\s*"([^"]+)"/.exec(yield* read(path.join(directory, "package.json")))?.[1]
        if (name !== undefined) return { name, directory }
        if (directory === path.dirname(directory)) return undefined
      }
      return undefined
    })

  const standing: Radar["standing"] = (file, now, names) =>
    Effect.gen(function*() {
      if (names.size === 0) return []
      // One look brings the whole tree up to date; each name is then a table lookup.
      const { files } = yield* driven(index.look({ root, hidden: true, globs: [], need: { kind: "any" } }))
      const stem = stemOf(file)
      const spoken = wordOf(stem)
      const modular = ecma.has(extensionOf(file))
      const home = modular ? yield* packageOf(file) : undefined
      const packageName = home?.name
      const known = new Set(files)
      const texts = new Map<string, string>()
      const textOf = (wanted: string): Fx<string> =>
        Effect.gen(function*() {
          const text = texts.get(wanted) ?? (yield* read(wanted))
          texts.set(wanted, text)
          return text
        })
      /**
       * Whether `name`, taken from `from` in `holder`, is the edited file's, directly or passed on by other
       * modules. `whole` asks for the edited module itself, passed on under that name.
       */
      const resolves = (holder: string, from: string, name: string, whole: boolean, depth = 0): Fx<boolean> =>
        Effect.gen(function*() {
          let target = path.join(path.dirname(holder), from)
          if (!from.startsWith(".")) {
            if (home === undefined || (from !== home.name && !from.startsWith(`${home.name}/`))) return false
            const inner = from.slice(home.name.length + 1)
            if (inner !== "") return !whole && bare(inner).split("/").at(-1) === stem
            const entry = ["src/index.ts", "index.ts", "src/index.js", "index.js"]
              .map((candidate) => path.join(home.directory, candidate)).find((candidate) => known.has(candidate))
            // A package whose entry cannot be read here is taken at its word.
            if (entry === undefined) return true
            target = entry
          }
          if (bare(target) === bare(file)) return !whole
          if (depth === 4) return false
          const stripped = bare(target)
          const module = [target, `${stripped}.ts`, `${stripped}/index.ts`, `${target}.js`, `${target}/index.js`]
            .find((candidate) => known.has(candidate))
          if (module === undefined) return false
          for (const next of importsOf(yield* textOf(module))) {
            if (!next.passed || (next.local !== name && next.local !== "*")) continue
            if (next.name === "*" && next.local !== "*") {
              if (whole && bare(path.join(path.dirname(module), next.from)) === bare(file)) return true
            } else {
              const inner = next.local === "*" ? name : next.name
              if (yield* resolves(module, next.from, inner, whole, depth + 1)) return true
            }
          }
          return false
        })
      /** Whether an ECMAScript file takes `name` from the edited one: `yes`, `no` for one it takes from elsewhere. */
      const takes = (holder: string, text: string, name: string): Fx<"yes" | "no" | "unsaid"> =>
        Effect.gen(function*() {
          let elsewhere = false
          for (const taken of importsOf(text)) {
            if (taken.name === name) {
              if (yield* resolves(holder, taken.from, name, false)) return "yes"
              elsewhere = true
            } else if (
              taken.local !== "*" &&
              reached(taken.local, name).test(text) &&
              (taken.name === "*"
                ? yield* resolves(holder, taken.from, name, false)
                : yield* resolves(holder, taken.from, taken.name, true))
            ) return "yes"
            // `import * as Name from "./Name.ts"` binds the module, not the type of the same name in it.
            else if (taken.local === name) elsewhere = true
          }
          return elsewhere ? "no" : "unsaid"
        })
      const refersHere = (text: string): boolean =>
        text.split("\n").some((line) => refers.test(line) && spoken.test(line))

      const found: Array<Stranded> = []
      for (const [name, kind] of names) {
        const text = (part: string): Need => ({ kind: "text", text: part })
        let holders = [...index.recall(files, text(name))].filter((holder) => holder !== file)
        const common = holders.length > COMMON
        if (common) {
          // An import spells the module between a slash or a quote and what ends it.
          const spelled = modular
            ? [
              ...["\"", "'", ".", "/"].map((end) => `/${stem}${end}`),
              ...(packageName === undefined ? [] : [`"${packageName}`, `'${packageName}`])
            ]
            : [stem]
          const need: Need = { kind: "all", needs: [text(name), { kind: "one", needs: spelled.map(text) }] }
          holders = [...index.recall(files, need)].filter((holder) => holder !== file)
        }
        yield* Effect.forEach(holders, textOf, { concurrency: 16, discard: true })
        const readings = holders.map((holder) => ({
          holder,
          text: texts.get(holder)!,
          ...reading(texts.get(holder)!, name, reaches(file, holder))
        }))
        const using = readings.filter((entry) => entry.uses.length > 0)
        const defining = new Set(using.filter((entry) => definitions(entry.holder, entry.text).has(name)))
        const unique = !common && defining.size === 0
        const strays: Array<typeof using[number]> = []
        let unattributed = 0
        for (const entry of using) {
          if (kind === "member") {
            // Only types say whose member a common name is. A wrong pointer is worse than a count.
            if (unique && using.length <= COMMON_MEMBER) strays.push(entry)
            else unattributed++
            continue
          }
          const taken = modular ? yield* takes(entry.holder, entry.text, name) : "unsaid"
          const likely = !defining.has(entry) && (unique || (!modular && refersHere(entry.text)))
          if (taken === "yes" || (taken === "unsaid" && likely)) strays.push(entry)
        }
        const own = now === undefined ? [] : reading(now, name, true).uses
        const left = own.length > 0 ? [{ holder: file, uses: own }, ...strays] : strays
        const mentions = unique ? readings.filter((entry) => entry.uses.length === 0 && entry.mentioned) : []
        if (left.length === 0 && mentions.length === 0 && unattributed === 0) continue
        found.push({
          name,
          uses: left.slice(0, MAX_USES).map(({ holder, uses }) => ({
            file: holder,
            line: uses[0]!.line,
            text: uses[0]!.text,
            more: uses.length - 1
          })),
          mentions: mentions.slice(0, MAX_USES).map((entry) => entry.holder),
          all: left.map((entry) => entry.holder),
          unattributed
        })
      }
      return found
    })

  return { standing, after: (file, before, now) => standing(file, now, lost(file, before, now)) }
}
