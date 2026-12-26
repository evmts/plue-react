/**
 * Ground truth for the history benchmark.
 *
 * `extract` reads one snapshot of a repository and writes the facts an agent
 * would remember about it, each with the lines it read them from. `truth`
 * reads a later snapshot and answers whether each fact still holds.
 *
 * Both sides use `JSON.parse` and the TypeScript syntax tree. The code under
 * test never sees either: it works on plain text, so it cannot grade itself.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { original } from "../src/original.ts"

export interface Evidence {
  readonly path: string
  readonly quote: string
}
export type Kind = "script" | "dependency" | "constant" | "signature"
export interface Claim {
  readonly key: string
  readonly kind: Kind
  readonly text: string
  readonly value: string
  readonly task: string
  readonly evidence: ReadonlyArray<Evidence>
  readonly subject: { readonly name: string; readonly owner: string; readonly path: string }
}
/** `held` is still true, `changed` has another value now, `gone` has no subject any more. */
export type Truth =
  | { readonly state: "held" }
  | { readonly state: "changed"; readonly value: string }
  | { readonly state: "gone" }
  | { readonly state: "ambiguous" }

const skippedDirectory = /^(node_modules|dist|build|coverage|\.git)$/
const skippedFile =
  /(^|\/)(tests?|__tests__|fixtures?|examples?|playground|generated)\/|\.(test|spec|bench|fuzz\.test)\.|\.d\.ts$/

/** Every file below `root`, repository-relative, sorted so a run is repeatable. */
export const walk = (root: string, keep: (path: string) => boolean): Array<string> => {
  const found: Array<string> = []
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (!skippedDirectory.test(entry.name)) visit(path)
      } else if (entry.isFile() && keep(relative(root, path))) found.push(relative(root, path))
    }
  }
  visit(root)
  return found.sort()
}

/** Repeatable numbers in [0, 1): each is the last times 48271, modulo the prime 2^31 - 1. */
export const seeded = (seed: number) => {
  const prime = 2 ** 31 - 1
  let last = (Math.abs(seed) * 7_919 + 104_729) % prime
  return () => (last = (last * 48_271) % prime) / prime
}

interface Declaration {
  readonly name: string
  readonly path: string
  readonly kind: "constant" | "signature"
  readonly value: string
  readonly start: number
  readonly end: number
  readonly exported: boolean
}
interface Manifest {
  readonly name: string
  readonly path: string
  readonly scripts: Record<string, string>
  /** Every declared version of each dependency, in any section. */
  readonly dependencies: Record<string, ReadonlyArray<string>>
}
export interface Snapshot {
  readonly root: string
  /** Names exported by files TypeScript cannot parse (VibeLang), which this oracle must not judge. */
  readonly unread: ReadonlySet<string>
  readonly declarations: ReadonlyMap<string, ReadonlyArray<Declaration>>
  readonly manifests: ReadonlyMap<string, ReadonlyArray<Manifest>>
}

/** Where a manifest states each kind of fact. */
const sections = {
  script: ["scripts"],
  dependency: ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
}
const list = (values: ReadonlyArray<string>) => values.join(", ")

/** Reads one snapshot into its declarations and package manifests. */
export const read = (root: string): Snapshot => {
  const ts = original.typescript()
  const evaluate = (node: any): unknown => {
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) {
      return evaluate(node.expression)
    }
    if (ts.isNumericLiteral(node)) return Number(node.text.replaceAll("_", ""))
    if (ts.isStringLiteralLike(node)) return node.text
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false
    if (ts.isBinaryExpression(node)) {
      const [left, right] = [evaluate(node.left), evaluate(node.right)]
      if (typeof left !== "number" || typeof right !== "number") return undefined
      if (node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) return left * right
      if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return left + right
      return undefined
    }
    if (ts.isArrayLiteralExpression(node)) {
      const items = node.elements.map(evaluate)
      return items.length > 0 && items.every((item: unknown) => typeof item === "string") ? items : undefined
    }
    return undefined
  }
  const show = (value: unknown): string => Array.isArray(value) ? list(value) : String(value)
  const parameters = (node: any): string | undefined =>
    node.parameters.length > 0 && node.parameters.every((parameter: any) => ts.isIdentifier(parameter.name))
      ? list(node.parameters.map((parameter: any) => parameter.name.text))
      : undefined
  const declarations = new Map<string, Array<Declaration>>()
  for (const path of walk(root, (path) => /\.tsx?$/.test(path) && !skippedFile.test(path))) {
    const source = readFileSync(join(root, path), "utf8")
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false)
    const add = (declaration: Omit<Declaration, "path">) => {
      const held = declarations.get(declaration.name)
      if (held === undefined) declarations.set(declaration.name, [{ ...declaration, path }])
      else held.push({ ...declaration, path })
    }
    // A caller of an overloaded function sees its overloads and never the signature that implements them.
    const overloaded = new Set<string>()
    for (const statement of file.statements) {
      const exported = statement.modifiers?.some((modifier: any) => modifier.kind === ts.SyntaxKind.ExportKeyword) ===
        true
      const start = statement.getStart(file)
      if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
        const value = parameters(statement)
        const name = statement.name.text
        if (statement.body === undefined) overloaded.add(name)
        else if (overloaded.has(name)) continue
        const end = statement.body === undefined ? statement.getEnd() : statement.body.getStart(file) + 1
        if (value !== undefined) add({ name, kind: "signature", value, exported, start, end })
      } else if (ts.isVariableStatement(statement)) {
        for (const { initializer, name } of statement.declarationList.declarations) {
          if (initializer === undefined || !ts.isIdentifier(name)) continue
          if (ts.isArrowFunction(initializer)) {
            const value = parameters(initializer)
            const end = initializer.equalsGreaterThanToken.getEnd()
            if (value !== undefined) add({ name: name.text, kind: "signature", value, exported, start, end })
          } else {
            const value = evaluate(initializer)
            const end = statement.getEnd()
            if (value !== undefined && show(value) !== "") {
              add({ name: name.text, kind: "constant", value: show(value), exported, start, end })
            } else {
              const raw = initializer.getText(file).replace(/\s+/g, " ").slice(0, 200)
              add({ name: name.text, kind: "constant", value: `(expression) ${raw}`, exported, start, end })
            }
          }
        }
      }
    }
  }
  const unread = new Set<string>()
  for (const path of walk(root, (path) => path.endsWith(".vibe"))) {
    const source = readFileSync(join(root, path), "utf8")
    for (const match of source.matchAll(/^(?:export )?(?:const|function|let) ([\w$]+)/gm)) unread.add(match[1]!)
  }
  const manifests = new Map<string, Array<Manifest>>()
  for (const path of walk(root, (path) => /(^|\/)package\.json$/.test(path) && !/(^|\/)fixtures?\//.test(path))) {
    let parsed: any
    try {
      parsed = JSON.parse(readFileSync(join(root, path), "utf8"))
    } catch {
      continue
    }
    if (typeof parsed?.name !== "string") continue
    const dependencies: Record<string, Array<string>> = {}
    for (const section of sections.dependency) {
      for (const [name, value] of Object.entries(parsed[section] ?? {})) (dependencies[name] ??= []).push(String(value))
    }
    const manifest = { name: parsed.name, path, scripts: parsed.scripts ?? {}, dependencies }
    const held = manifests.get(parsed.name)
    if (held === undefined) manifests.set(parsed.name, [manifest])
    else held.push(manifest)
  }
  return { root, unread, declarations, manifests }
}

const wording: Record<Kind, ReadonlyArray<(name: string, owner: string, value: string) => string>> = {
  script: [
    (name, owner, value) => `The ${name} script of ${owner} runs \`${value}\`.`,
    (name, owner, value) => `To ${name} ${owner}, the package runs ${value}`,
    (name, owner, value) => `${owner}: script "${name}" is "${value}"`
  ],
  dependency: [
    (name, owner, value) => `${owner} depends on ${name} ${value}.`,
    (name, owner, value) => `The version of ${name} that ${owner} declares is "${value}".`
  ],
  constant: [
    (name, _owner, value) => `${name} is ${value}.`,
    (name, _owner, value) => `The value of \`${name}\` is \`${value}\`, set in the source.`,
    (name, _owner, value) => `${name} defaults to ${value}`
  ],
  signature: [
    (name, _owner, value) => `${name} takes (${value}).`,
    (name, _owner, value) => `Call \`${name}(${value})\`; those are all of its parameters.`
  ]
}
const asking: Record<Kind, (name: string, owner: string) => string> = {
  script: (name, owner) => `How do I run ${name} for the ${owner} package? Please find the script and run it.`,
  dependency: (name, owner) => `Which version of ${name} does the ${owner} package use? I need to pin it in the docs.`,
  constant: (name) => `What is the value of ${name} and is it the right one for this change?`,
  signature: (name) => `I want to call ${name} from the new module. What are the parameters it takes?`
}

/** The whole line of `source` that holds `offset`, and its bounds. */
const lineAt = (source: string, offset: number) => {
  const start = source.lastIndexOf("\n", offset - 1) + 1
  const end = source.indexOf("\n", offset)
  return { start, end: end < 0 ? source.length : end }
}

/**
 * The facts one snapshot supports, at most `perKind` of each kind.
 *
 * Three quotes in ten carry a neighbouring line each side, as an agent quoting
 * a rough range does. A quote its file holds more than once is widened upwards
 * until it is the only one, as an agent told so would do.
 */
export const extract = (
  snapshot: Snapshot,
  options: { readonly perKind: number; readonly seed: number }
): Array<Claim> => {
  const random = seeded(options.seed)
  const sample = <A>(items: Array<A>): Array<A> =>
    items.map((item) => ({ item, at: random() })).sort((a, b) => a.at - b.at).slice(0, options.perKind)
      .map(({ item }) => item)
  const quoted = (source: string, start: number, end: number): string => {
    let [from, to] = [lineAt(source, start).start, lineAt(source, Math.max(start, end - 1)).end]
    if (random() < 0.3) {
      from = from === 0 ? 0 : lineAt(source, from - 1).start
      to = to >= source.length ? to : lineAt(source, to + 1).end
    }
    for (let held = source.slice(from, to).trim(); from > 0 && source.indexOf(held) !== source.lastIndexOf(held);) {
      from = lineAt(source, from - 1).start
      held = source.slice(from, to).trim()
    }
    return source.slice(from, to)
  }
  const claim = (
    kind: Kind,
    name: string,
    owner: string,
    path: string,
    value: string,
    evidence: ReadonlyArray<Evidence>
  ): Claim => ({
    key: `${kind}/${owner === "" ? "" : `${owner}/`}${name}`,
    kind,
    text: wording[kind][Math.floor(random() * wording[kind].length)]!(name, owner, value),
    value,
    task: asking[kind](name, owner),
    evidence,
    subject: { name, owner, path }
  })
  const claims: Array<Claim> = []
  const unique = [...snapshot.manifests.values()].filter((held) => held.length === 1).map((held) => held[0]!)
  for (const kind of ["script", "dependency"] as const) {
    const all = unique.flatMap((manifest) =>
      (kind === "script"
        ? Object.entries(manifest.scripts)
        : Object.entries(manifest.dependencies).filter(([, all]) => all.length === 1).map(([name, all]) =>
          [name, all[0]!] as const
        ))
        .filter(([, value]) => typeof value === "string" && value !== "")
        .map(([name, value]) => ({ manifest, name, value }))
    )
    for (const { manifest, name, value } of sample(all)) {
      const source = readFileSync(join(snapshot.root, manifest.path), "utf8")
      const line = `${JSON.stringify(name)}: ${JSON.stringify(value)}`
      const at = sections[kind].reduce((at, section) => {
        const opens = source.search(new RegExp(`^\\s*"${section}": \\{`, "m"))
        const here = opens < 0 ? -1 : source.indexOf(line, opens)
        // A script may hold a brace; the section's own closes on a line of its own.
        return at >= 0 || here < 0 || /\n\s*\}/.test(source.slice(opens, here)) ? at : here
      }, -1)
      const owner = source.indexOf(`"name": ${JSON.stringify(manifest.name)}`)
      if (at < 0 || owner < 0) continue
      claims.push(claim(kind, name, manifest.name, manifest.path, value, [
        { path: manifest.path, quote: quoted(source, at, at + line.length) },
        { path: manifest.path, quote: source.slice(owner, lineAt(source, owner).end) }
      ]))
    }
  }
  const single = [...snapshot.declarations.values()].filter((held) => held.length === 1 && held[0]!.exported)
    .map((held) => held[0]!)
  for (const kind of ["constant", "signature"] as const) {
    const all = single.filter((declaration) =>
      declaration.kind === kind && !declaration.value.startsWith("(expression)") && declaration.value.length <= 300
    )
    for (const { end, name, path, start, value } of sample(all)) {
      const source = readFileSync(join(snapshot.root, path), "utf8")
      claims.push(claim(kind, name, "", path, value, [{ path, quote: quoted(source, start, end) }]))
    }
  }
  return claims
}

const ownerOf = (root: string, path: string): string => {
  for (let directory = dirname(path); ; directory = dirname(directory)) {
    const manifest = join(root, directory, "package.json")
    if (existsSync(manifest)) {
      const name = JSON.parse(readFileSync(manifest, "utf8")).name
      if (typeof name === "string") return name
    }
    if (directory === "." || directory === "/") return ""
  }
}

/** Whether `claim`, taken from `before`, still holds in `after`. */
export const truth = (claim: Claim, before: Snapshot, after: Snapshot): Truth => {
  const settle = (value: string | undefined): Truth =>
    value === undefined ? { state: "gone" } : value === claim.value ? { state: "held" } : { state: "changed", value }
  if (claim.kind === "script" || claim.kind === "dependency") {
    const held = after.manifests.get(claim.subject.owner) ?? []
    if (held.length > 1) return { state: "ambiguous" }
    if (claim.kind === "script") return settle(held[0]?.scripts[claim.subject.name])
    const versions = held[0]?.dependencies[claim.subject.name] ?? []
    return settle(versions.includes(claim.value) ? claim.value : versions[0])
  }
  if (after.unread.has(claim.subject.name)) return { state: "ambiguous" }
  const every = after.declarations.get(claim.subject.name) ?? []
  const exported = every.filter((declaration) => declaration.exported)
  const held = exported.length > 0 ? exported : every
  // Several declarations of one name in one file are its overloads, and any of them may bear the claim out.
  const only = (group: ReadonlyArray<Declaration>): Truth | undefined =>
    new Set(group.map((declaration) => declaration.path)).size !== 1 ? undefined
      : settle((group.find((declaration) => declaration.value === claim.value) ?? group[0]!).value)
  const owner = ownerOf(before.root, claim.subject.path)
  return held.length === 0 ? { state: "gone" }
    : only(held) ?? only(held.filter((declaration) => declaration.path === claim.subject.path)) ??
      only(held.filter((declaration) => ownerOf(after.root, declaration.path) === owner)) ?? { state: "ambiguous" }
}

/** Every sentence `extract` could write that is literally true of `snapshot`. */
export const statements = (snapshot: Snapshot): ReadonlySet<string> => {
  const all = new Set<string>()
  const add = (kind: Kind, name: string, owner: string, value: string) => {
    for (const write of wording[kind]) all.add(write(name, owner, value))
  }
  for (const [owner, held] of snapshot.manifests) {
    for (const { dependencies, scripts } of held) {
      for (const [name, value] of Object.entries(scripts)) add("script", name, owner, value)
      for (const [name, versions] of Object.entries(dependencies)) {
        for (const value of versions) add("dependency", name, owner, value)
      }
    }
  }
  for (const [name, held] of snapshot.declarations) for (const { kind, value } of held) add(kind, name, "", value)
  return all
}
