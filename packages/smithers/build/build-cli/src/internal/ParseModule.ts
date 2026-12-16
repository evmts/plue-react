/**
 * Syntax-only parsing with TypeScript's native compiler.
 *
 * The compiler sees a closed virtual project, never the caller's
 * tsconfig, imports, libraries, or filesystem. It does not check types or emit.
 * Each call owns and closes its compiler process; the returned tree is backed
 * by the already transferred source buffer and survives closing the session.
 *
 * @since 1.0.0-rc.0
 * @private
 */

import { resolve } from "node:path"
import type { SourceFile } from "typescript-7/unstable/ast"
import { API, type APIOptions } from "typescript-7/unstable/sync"

/** The syntax operations a parsing invocation owns. */
interface SyntaxSession {
  updateSnapshot(options: { openProjects: Array<string> }): {
    getProject(config: string): {
      readonly program: { getSourceFile(file: string): SourceFile | undefined }
    } | undefined
  }
  close(): void
}

/**
 * Parses one module without granting the compiler a real filesystem view.
 *
 * @since 1.0.0-rc.0
 * @private
 */
export const parseModule = (
  path: string,
  text: string,
  open: (options: APIOptions) => SyntaxSession = (options) => new API(options)
): SourceFile => {
  return parseModules([{ path, text }], open)[0]!
}

/**
 * The grammar used for both parsing and row caching.
 *
 * @since 1.0.0-rc.0
 * @private
 */
export const syntaxExtension = (path: string): string =>
  /\.(tsx|jsx|mts|cts|mjs|cjs|js)$/i.exec(path)?.[1]?.toLowerCase() ?? "ts"

/**
 * Parse one bounded group of cache misses in a single syntax-only session.
 *
 * @since 1.0.0-rc.0
 * @private
 */
export const parseModules = (
  inputs: ReadonlyArray<{ readonly path: string; readonly text: string }>,
  open: (options: APIOptions) => SyntaxSession = (options) => new API(options)
): ReadonlyArray<SourceFile> => {
  if (inputs.length === 0) return []
  const directory = resolve(".__smithers_syntax__").replace(/\\/g, "/")
  const config = `${directory}/tsconfig.json`
  const files = new Map<string, string>()
  const names = inputs.map(({ path, text }, index) => {
    const name = `input${index || ""}.${syntaxExtension(path)}`
    files.set(`${directory}/${name}`, text)
    return name
  })
  files.set(
    config,
    JSON.stringify({
      files: names,
      compilerOptions: { noLib: true, noResolve: true, allowJs: true, types: [] }
    })
  )
  const api = open({
    cwd: directory,
    fs: {
      readFile: (name) => files.get(name) ?? null,
      fileExists: (name) => files.has(name),
      directoryExists: (name) => name === directory,
      getAccessibleEntries: () => ({ files: [], directories: [] }),
      realpath: (name) => name
    }
  })
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] })
    const project = snapshot.getProject(config)
    return names.map((name, index) => {
      const source = project?.program.getSourceFile(`${directory}/${name}`)
      if (source === undefined) throw new Error(`TypeScript did not return a syntax tree for ${inputs[index]!.path}`)
      return source
    })
  } finally {
    api.close()
  }
}
