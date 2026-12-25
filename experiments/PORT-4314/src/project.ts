/** Type-checked view of a set of TypeScript files, and the callable entry points it exports. */
import { dirname } from "node:path"
import ts from "typescript"

export type Files = Readonly<Record<string, string>>

/** Just enough platform surface for code that touches timers and file handles; no DOM, no @types/node. */
const AMBIENT = `
declare function setTimeout(f: (...a: any[]) => void, ms?: number, ...a: any[]): number
declare function clearTimeout(id: number | undefined): void
declare function setInterval(f: (...a: any[]) => void, ms?: number, ...a: any[]): number
declare function clearInterval(id: number | undefined): void
declare const console: { log(...a: any[]): void; warn(...a: any[]): void; error(...a: any[]): void }
declare module "node:fs/promises" {
  export interface FileHandle { readFile(encoding?: string): Promise<string>; close(): Promise<void> }
  export function open(path: string, flags?: string): Promise<FileHandle>
}
`
const AMBIENT_NAME = "/ambient.d.ts"
const options: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
  lib: ["lib.es2022.d.ts"],
  types: [],
  skipLibCheck: true
}
const libDir = dirname(ts.getDefaultLibFilePath(options))
const parsed = new Map<string, ts.SourceFile>()

const parse = (name: string, text: string): ts.SourceFile => {
  const key = `${name}\0${text}`
  let file = parsed.get(key)
  if (file === undefined) {
    file = ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true)
    if (parsed.size > 2000) parsed.clear()
    parsed.set(key, file)
  }
  return file
}

export const makeProgram = (files: Files): ts.Program => {
  const at = (name: string): string | undefined =>
    name === AMBIENT_NAME
      ? AMBIENT
      : name.startsWith("/src-root/")
        ? files[name.slice("/src-root/".length)]
        : name.startsWith(libDir)
          ? ts.sys.readFile(name)
          : undefined
  const host: ts.CompilerHost = {
    getSourceFile: (name) => {
      const text = at(name)
      return text === undefined ? undefined : parse(name, text)
    },
    getDefaultLibFileName: () => ts.getDefaultLibFilePath(options),
    getDefaultLibLocation: () => libDir,
    writeFile: () => {},
    getCurrentDirectory: () => "/src-root",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => at(name) !== undefined,
    readFile: at,
    directoryExists: (name) =>
      name === "/src-root" || Object.keys(files).some((file) => `/src-root/${file}`.startsWith(`${name}/`))
  }
  return ts.createProgram([AMBIENT_NAME, ...Object.keys(files).map((file) => `/src-root/${file}`)], options, host)
}

export const sourceOf = (program: ts.Program, file: string): ts.SourceFile => {
  const source = program.getSourceFile(`/src-root/${file}`)
  if (source === undefined) throw new Error(`no such file: ${file}`)
  return source
}

/** Error codes per file. A mutant that adds one would never reach a reviewer, because the type checker stops it. */
export const typeErrors = (program: ts.Program, files: ReadonlyArray<string>): number =>
  files.reduce((sum, file) => {
    const source = sourceOf(program, file)
    return sum + program.getSyntacticDiagnostics(source).length + program.getSemanticDiagnostics(source).length
  }, 0)

/** Resolves a relative import to a project file, or undefined. */
export const resolveImport = (files: Files, from: string, specifier: string): string | undefined => {
  if (!specifier.startsWith(".")) return undefined
  const parts = from.split("/").slice(0, -1)
  for (const part of specifier.split("/")) {
    if (part === "..") parts.pop()
    else if (part !== ".") parts.push(part)
  }
  const stem = parts.join("/")
  return [stem, stem.replace(/\.js$/, ".ts"), `${stem}.ts`, `${stem}/index.ts`].find((name) => name in files)
}

const specifiers = new Map<string, string[]>()
const importsOf = (text: string): string[] => {
  let found = specifiers.get(text)
  if (found === undefined) {
    found = ts.preProcessFile(text).importedFiles.map((entry) => entry.fileName)
    if (specifiers.size > 2000) specifiers.clear()
    specifiers.set(text, found)
  }
  return found
}

export const importersOf = (files: Files, target: string): string[] =>
  Object.keys(files).filter((file) =>
    file !== target &&
    importsOf(files[file]).some((specifier) => resolveImport(files, file, specifier) === target)
  )

/** The files plus everything they import, directly or not. */
export const closureOf = (files: Files, roots: ReadonlyArray<string>): string[] => {
  const seen = new Set(roots)
  for (const file of seen) {
    for (const specifier of importsOf(files[file])) {
      const target = resolveImport(files, file, specifier)
      if (target !== undefined) seen.add(target)
    }
  }
  return [...seen]
}

export interface Entry {
  readonly file: string
  readonly name: string
  readonly signature: ts.Signature
  readonly node: ts.Node
}

/** Exported functions of one file. Classes and default-exported values are out of scope for this slice. */
export const entriesOf = (program: ts.Program, file: string): Entry[] => {
  const checker = program.getTypeChecker()
  const source = sourceOf(program, file)
  const symbol = checker.getSymbolAtLocation(source)
  if (symbol === undefined) return []
  const entries: Entry[] = []
  for (const exported of checker.getExportsOfModule(symbol)) {
    const target = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
    const node = target.valueDeclaration
    if (node === undefined || node.getSourceFile() !== source) continue
    if (!ts.isFunctionDeclaration(node) && !ts.isVariableDeclaration(node)) continue
    const signature = checker.getTypeOfSymbolAtLocation(target, node).getCallSignatures()[0]
    if (signature !== undefined) entries.push({ file, name: exported.name, signature, node })
  }
  return entries
}
