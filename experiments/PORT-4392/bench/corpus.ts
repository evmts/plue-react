/**
 * A generated repository in nine languages whose stranded uses are known
 * because the generator placed them. The same seed writes the same tree.
 *
 *   node bench/corpus.ts <new directory> <files> [seed]
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { random } from "../test/support.ts"

/** One definition, who uses it, and who only looks as if they do. */
export interface Planted {
  readonly language: string
  readonly name: string
  readonly home: string
  readonly before: string
  /** `before` with the definition renamed, as an edit that stopped at one file leaves it. */
  readonly now: string
  readonly users: ReadonlyArray<string>
  readonly decoys: ReadonlyArray<string>
}

interface Language {
  readonly extension: string
  readonly define: (name: string) => string
  /** A file at `from` that uses `name` out of the module `stem` in `folder`. */
  readonly use: (name: string, stem: string, folder: string) => string
  readonly line: (left: string, right: string, at: number) => string
}
const c = (left: string, right: string, at: number) => `  ${left} = ${right} + ${at};`
const languages: Readonly<Record<string, Language>> = {
  typescript: {
    extension: ".ts",
    define: (name) => `export const ${name} = (value: number): number => value * 2`,
    use: (name, stem) => `import { ${name} } from "../shared/${stem}.ts"\nexport const total = ${name}(21)`,
    line: (left, right, at) => `const ${left}${at} = ${right}(${at})`
  },
  vibe: {
    extension: ".vibe",
    define: (name) => `export const ${name} = 3`,
    use: (name, stem) => `import { ${name} } from "../shared/${stem}.vibe"\nconst twice = ${name} * 2`,
    line: (left, right, at) => `const ${left}${at} = ${right}! + ${at}`
  },
  python: {
    extension: ".py",
    define: (name) => `def ${name}(value):\n    return value * 2`,
    use: (name, stem, folder) => `from ${folder}.${stem} import ${name}\n\nprint(${name}(21))`,
    line: (left, right, at) => `${left}_${at} = ${right}(${at})`
  },
  go: {
    extension: ".go",
    define: (name) => `func ${name[0]!.toUpperCase()}${name.slice(1)}(value int) int { return value * 2 }`,
    use: (name, _, folder) =>
      `import "example.test/${folder}"\n\nvar total = ${folder}.${name[0]!.toUpperCase()}${name.slice(1)}(21)`,
    line: (left, right, at) => `var ${left}${at} = ${right}(${at})`
  },
  rust: {
    extension: ".rs",
    define: (name) => `pub fn ${name}(value: u32) -> u32 { value * 2 }`,
    use: (name, stem) => `use crate::shared::${stem}::${name};\npub fn total() -> u32 { ${name}(21) }`,
    line: (left, right, at) => `    let ${left}_${at} = ${right}(${at});`
  },
  java: {
    extension: ".java",
    define: (name) => `  public static int ${name}(int value) {\n    return value * 2;\n  }`,
    use: (name, stem) => `import static shared.${stem}.${name};\nclass Uses { int total = ${name}(21); }`,
    line: c
  },
  c: {
    extension: ".c",
    define: (name) => `int ${name}(int value) {\n  return value * 2;\n}`,
    use: (name, stem) => `#include "../shared/${stem}.h"\nint total(void) { return ${name}(21); }`,
    line: c
  },
  sql: {
    extension: ".sql",
    define: (name) => `CREATE TABLE ${name} (\n  id integer PRIMARY KEY\n);`,
    // No import joins a query to its table. Only the name does.
    use: (name) => `SELECT id FROM ${name} WHERE id > 21;`,
    line: (left, right, at) => `SELECT ${left} FROM ${right}_${at};`
  },
  environment: {
    extension: ".env",
    define: (name) => `${name.toUpperCase()}=21`,
    use: (name) => `const setting = process.env.${name.toUpperCase()}`,
    line: (left, _, at) => `${left.toUpperCase()}_${at}=${at}`
  }
}

const syllables = "ba co de fi gu ha jo ke li mu na po qui ra se to ve wi xe zo".split(" ")

export const generate = (root: string, files: number, seed = 4392): ReadonlyArray<Planted> => {
  if (existsSync(join(root, "p0"))) throw new Error(`${root} already holds a corpus`)
  const next = random(seed)
  const below = (limit: number): number => Math.floor(next() * limit)
  const spelled = (parts: number): string => {
    let name = ""
    for (let part = 0; part < parts; part++) {
      const piece = syllables[below(syllables.length)]! + syllables[below(syllables.length)]!
      name += part === 0 ? piece : piece[0]!.toUpperCase() + piece.slice(1)
    }
    return name
  }
  // A few words are everywhere and most are rare, as identifiers are.
  const vocabulary = Array.from({ length: 6_000 }, () => spelled(1 + below(3)))
  const word = (): string => vocabulary[Math.floor(vocabulary.length * next() ** 3)]!
  const written = new Map<string, string>()
  const names = Object.keys(languages)
  const body = (language: Language, lines: number): string =>
    Array.from({ length: lines }, (_, at) => language.line(word(), word(), at)).join("\n")
  const lines = (): number => 10 + below(below(20) === 0 ? 900 : 90)
  const put = (path: string, content: string): string => {
    const absolute = join(root, path)
    written.set(absolute, content)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, content)
    return absolute
  }
  const planted: Array<Planted> = []
  const symbols = Math.min(180, Math.floor(files / 40))
  for (let symbol = 0; symbol < symbols; symbol++) {
    const kind = names[symbol % names.length]!
    const language = languages[kind]!
    const name = `${spelled(3)}${symbol}`
    const stem = `${spelled(2)}${symbol}`
    const spelling = kind === "go"
      ? name[0]!.toUpperCase() + name.slice(1)
      : kind === "environment"
      ? name.toUpperCase()
      : name
    const folder = "shared"
    const text = `${body(language, 40)}\n${language.define(name)}\n${body(language, 40)}\n`
    const home = put(`p${symbol % 40}/${folder}/${stem}${language.extension}`, text)
    const users = Array.from({ length: 1 + below(6) }, (_, at) =>
      put(
        `p${symbol % 40}/use${at}/${stem}Uses${kind === "environment" ? ".js" : language.extension}`,
        `${language.use(name, stem, folder)}\n${body(language, 30)}\n`
      ))
    const mark = kind === "python" || kind === "environment" ? "#" : kind === "sql" ? "--" : "//"
    const decoys = [
      // A longer name that contains it, and a comment that says it.
      put(
        `p${symbol % 40}/near/${stem}Near${language.extension}`,
        `${language.line(`${spelling}Extra`, "other", 1)}\n${body(language, 20)}\n`
      ),
      put(
        `p${symbol % 40}/note/${stem}Note${language.extension}`,
        `${mark} ${spelling} is described here\n${body(language, 20)}\n`
      )
    ]
    const now = text.replaceAll(spelling, `${spelling}Renamed`)
    planted.push({ language: kind, name: spelling, home, before: text, now, users, decoys })
  }
  for (let at = written.size; at < files; at++) {
    const language = languages[names[at % (names.length - 1)]!]!
    put(`p${at % 40}/d${at % 97}/${word()}${at}${language.extension}`, `${body(language, lines())}\n`)
  }
  put("package.json", "{ \"name\": \"generated\" }\n")
  return planted
}

if (import.meta.main) {
  const [root, files = "20000", seed = "4392"] = process.argv.slice(2)
  if (root === undefined) throw new Error("usage: node bench/corpus.ts <new directory> <files> [seed]")
  const planted = generate(root, Number(files), Number(seed))
  writeFileSync(`${root}.json`, JSON.stringify(planted))
  console.log(`${files} files, ${planted.length} planted definitions, answers in ${root}.json`)
}
