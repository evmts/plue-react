/**
 * Extract imports and exported symbol surfaces from source snapshots.
 *
 * @since 1.0.0
 */

import { type SyntaxToken, tokenizeSource } from "./Lexer.ts"
import { compareText, normalizePosix } from "./Paths.ts"

/**
 * One extracted module reference from syntax analysis.
 *
 * @category models
 * @since 1.0.0
 */
export interface SyntaxImport {
  readonly specifier: string
  readonly form: "import" | "export" | "require" | "dynamic-import" | "reference"
  readonly typeOnly: boolean
  readonly dynamic: boolean
  readonly names: ReadonlyArray<string>
  readonly namespaceOrDefault: boolean
}

/**
 * One extracted top-level exported symbol surface with separated signature and
 * implementation fingerprints.
 *
 * @category models
 * @since 1.0.0
 */
export interface SyntaxExport {
  readonly name: string
  readonly kind: "type" | "value" | "reexport"
  readonly signature: string
  readonly body: string
}

/**
 * Complete syntax summary of one source module.
 *
 * @category models
 * @since 1.0.0
 */
export interface ModuleSyntax {
  readonly normalizedCode: string
  readonly runtimeFingerprint: string
  readonly imports: ReadonlyArray<SyntaxImport>
  readonly exports: ReadonlyMap<string, SyntaxExport>
  readonly hasOpenImport: boolean
}

/**
 * Compact source-free dependency summary of one module containing only its
 * import/reference directives and open-import flag.
 *
 * @category models
 * @since 1.0.0
 */
export interface ModuleDependencySyntax {
  readonly imports: ReadonlyArray<SyntaxImport>
  readonly hasOpenImport: boolean
}

const skipBalanced = (tokens: ReadonlyArray<SyntaxToken>, start: number, open: string, close: string): number => {
  let depth = 0
  let i = start
  while (i < tokens.length) {
    const t = tokens[i]!.text
    if (t === open) depth += 1
    else if (t === close) {
      depth -= 1
      if (depth <= 0) return i + 1
    }
    i += 1
  }
  return i
}

const sliceText = (tokens: ReadonlyArray<SyntaxToken>, start: number, end: number): string => {
  const parts: Array<string> = []
  for (let i = start; i < end && i < tokens.length; i++) parts.push(tokens[i]!.text)
  return parts.join(" ")
}

const parseNamedSpecifiers = (
  tokens: ReadonlyArray<SyntaxToken>,
  braceStart: number
): { readonly names: ReadonlyArray<string>; readonly next: number; readonly allTypeOnly: boolean } => {
  const names: Array<string> = []
  let allTypeOnly = true
  let sawAny = false
  let i = braceStart + 1
  while (i < tokens.length && tokens[i]!.text !== "}") {
    if (tokens[i]!.text === ",") {
      i += 1
      continue
    }
    let itemTypeOnly = false
    if (tokens[i]!.text === "type" && tokens[i + 1]?.kind === "ident" && tokens[i + 1]!.text !== "as") {
      itemTypeOnly = true
      i += 1
    }
    const exportedName = tokens[i]
    if (exportedName !== undefined && (exportedName.kind === "ident" || exportedName.kind === "string")) {
      sawAny = true
      if (!itemTypeOnly) allTypeOnly = false
      names.push(exportedName.value)
      i += 1
      if (tokens[i]?.text === "as" && tokens[i + 1] !== undefined) i += 2
    } else {
      i += 1
    }
  }
  return { names, next: Math.min(tokens.length, i + 1), allTypeOnly: sawAny && allTypeOnly }
}

const fileReaders = new Set([
  "readFile",
  "readFileSync",
  "createReadStream",
  "readdir",
  "readdirSync",
  "existsSync",
  "stat",
  "statSync"
])

// Never evaluate source. Only accept a complete string argument, with no
// substitutions or escape sequences that would need runtime interpretation.
const literalPath = (tokens: ReadonlyArray<SyntaxToken>, at: number): string | undefined => {
  const token = tokens[at]
  if (token?.kind !== "string" && token?.kind !== "template") return undefined
  if (token.text.includes("\\") || !token.text.endsWith(token.text[0]!)) return undefined
  const next = tokens[at + 1]?.text
  return next === "," || next === ")" ? token.value : undefined
}

// Keep module-relative paths distinct from plain file reads. The latter
// depend on a test runner's working directory, unavailable in this snapshot.
const modulePath = (tokens: ReadonlyArray<SyntaxToken>, at: number): string | undefined => {
  if (tokens[at]?.text === "new" && tokens[at + 1]?.text === "URL" && tokens[at + 2]?.text === "(") {
    const part = literalPath(tokens, at + 3)
    if (!part || /^(?:\/|[a-z]+:)|[%?#]/i.test(part) || sliceText(tokens, at + 5, at + 10) !== "import . meta . url") {
      return undefined
    }
    return part.startsWith("./") || part.startsWith("../") ? part : "./" + part
  }
  let i = at
  if (tokens[i + 1]?.text === ".") i += 2
  if ((tokens[i]?.text !== "join" && tokens[i]?.text !== "resolve") || tokens[i + 1]?.text !== "(") return undefined
  i += 2
  if (tokens[i]?.text === "__dirname") i++
  else if (["import . meta . dir", "import . meta . dirname"].includes(sliceText(tokens, i, i + 5))) i += 5
  else return undefined
  const segments = ["."]
  while (tokens[i]?.text === ",") {
    const segment = literalPath(tokens, i + 1)
    if (!segment || segment.startsWith("/")) return undefined
    segments.push(segment)
    i += 2
  }
  return tokens[i]?.text === ")" ? segments.join("/") + (segments.length === 1 ? "/" : "") : undefined
}

/**
 * Analyze one TypeScript, JavaScript or VibeLang source file into normalized
 * code/runtime fingerprints, module imports (with imported symbol names and
 * namespace member reads) and exported API signatures vs implementation bodies.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const analyzeModuleSyntax = (source: string): ModuleSyntax => {
  const tokens = tokenizeSource(source)
  const normalizedCode = sliceText(tokens, 0, tokens.length)

  interface MutableImport {
    specifier: string
    form: SyntaxImport["form"]
    typeOnly: boolean
    dynamic: boolean
    names: Set<string>
    namespaceOrDefault: boolean
  }

  const imports: Array<MutableImport> = []
  const bindingToImport = new Map<string, MutableImport>()
  const readers = new Set(fileReaders)
  const exportsMap = new Map<string, SyntaxExport>()
  const runtimeParts: Array<string> = []
  let hasOpenImport = false

  let braceDepth = 0
  let parenDepth = 0
  let i = 0

  const findStatementEnd = (from: number): number => {
    let bd = 0
    let pd = 0
    let bkd = 0
    let k = from
    while (k < tokens.length) {
      const t = tokens[k]!.text
      if (t === "{") bd += 1
      else if (t === "}") {
        if (bd === 0) return k
        bd -= 1
        if (bd === 0 && pd === 0 && bkd === 0) return k + 1
      } else if (t === "(") pd += 1
      else if (t === ")") pd = Math.max(0, pd - 1)
      else if (t === "[") bkd += 1
      else if (t === "]") bkd = Math.max(0, bkd - 1)
      else if (t === ";" && bd === 0 && pd === 0 && bkd === 0) return k + 1
      else if (
        k > from && bd === 0 && pd === 0 && bkd === 0 &&
        (t === "export" || t === "import")
      ) {
        return k
      }
      k += 1
    }
    return k
  }

  while (i < tokens.length) {
    const tok = tokens[i]!

    // Top-level import declarations
    if (braceDepth === 0 && parenDepth === 0 && tok.text === "import" && tokens[i + 1]?.text !== "(") {
      let k = i + 1
      if (tokens[k]?.kind === "string") {
        imports.push({
          specifier: tokens[k]!.value,
          form: "import",
          typeOnly: false,
          dynamic: false,
          names: new Set(),
          namespaceOrDefault: false
        })
        runtimeParts.push("import", tokens[k]!.text)
        i = k + 1
        continue
      }
      let typeOnly = false
      if (tokens[k]?.text === "type" && tokens[k + 1]?.text !== "from") {
        typeOnly = true
        k += 1
      }
      const names = new Set<string>()
      const bindings: Array<string> = []
      let nsOrDef = false
      let allNamedTypeOnly = false
      if (tokens[k]?.kind === "ident" && tokens[k]!.text !== "from") {
        names.add("default")
        bindings.push(tokens[k]!.value)
        nsOrDef = true
        k += 1
        if (tokens[k]?.text === ",") k += 1
      }
      if (tokens[k]?.text === "*" && tokens[k + 1]?.text === "as" && tokens[k + 2]?.kind === "ident") {
        bindings.push(tokens[k + 2]!.value)
        nsOrDef = true
        k += 3
      } else if (tokens[k]?.text === "{") {
        const parsed = parseNamedSpecifiers(tokens, k)
        for (const name of parsed.names) names.add(name)
        allNamedTypeOnly = parsed.allTypeOnly && !nsOrDef
        k = parsed.next
      }
      if (tokens[k]?.text === "from" && tokens[k + 1]?.kind === "string") {
        const entry: MutableImport = {
          specifier: tokens[k + 1]!.value,
          form: "import",
          typeOnly: typeOnly || allNamedTypeOnly,
          dynamic: false,
          names,
          namespaceOrDefault: nsOrDef
        }
        imports.push(entry)
        for (const binding of bindings) bindingToImport.set(binding, entry)
        if (!entry.typeOnly && /^(?:node:)?fs(?:\/promises)?$/.test(entry.specifier)) {
          for (let m = i; m < k; m++) {
            if (fileReaders.has(tokens[m]!.text) && tokens[m + 1]?.text === "as") readers.add(tokens[m + 2]!.text)
          }
        }
        if (!entry.typeOnly) runtimeParts.push(sliceText(tokens, i, k + 2))
        i = k + 2
        continue
      }
    }

    // Top-level export declarations
    if (braceDepth === 0 && parenDepth === 0 && tok.text === "export") {
      let k = i + 1
      let isTypeDecl = false
      if (tokens[k]?.text === "declare") k += 1
      if (tokens[k]?.text === "type" && tokens[k + 1]?.text !== "=") {
        if (tokens[k + 1]?.text === "{" || tokens[k + 1]?.text === "*") {
          isTypeDecl = true
          k += 1
        }
      }

      // export [type] * [as ns] from "spec"
      if (tokens[k]?.text === "*") {
        let j = k + 1
        let alias: string | undefined
        if (tokens[j]?.text === "as" && tokens[j + 1]?.kind === "ident") {
          alias = tokens[j + 1]!.value
          j += 2
        }
        if (tokens[j]?.text === "from" && tokens[j + 1]?.kind === "string") {
          const spec = tokens[j + 1]!.value
          imports.push({
            specifier: spec,
            form: "export",
            typeOnly: isTypeDecl,
            dynamic: false,
            names: new Set(),
            namespaceOrDefault: true
          })
          const expName = alias ?? `*:${spec}`
          exportsMap.set(expName, {
            name: expName,
            kind: isTypeDecl ? "type" : "reexport",
            signature: sliceText(tokens, i, j + 2),
            body: ""
          })
          if (!isTypeDecl) runtimeParts.push(sliceText(tokens, i, j + 2))
          i = j + 2
          continue
        }
      }

      // export [type] { a, b as c } [from "spec"]
      if (tokens[k]?.text === "{") {
        const parsed = parseNamedSpecifiers(tokens, k)
        const effectiveTypeOnly = isTypeDecl || parsed.allTypeOnly
        let end = parsed.next
        if (tokens[end]?.text === "from" && tokens[end + 1]?.kind === "string") {
          const spec = tokens[end + 1]!.value
          imports.push({
            specifier: spec,
            form: "export",
            typeOnly: effectiveTypeOnly,
            dynamic: false,
            names: new Set(parsed.names),
            namespaceOrDefault: false
          })
          end += 2
        }
        const sig = sliceText(tokens, i, end)
        for (const name of parsed.names) {
          exportsMap.set(name, {
            name,
            kind: effectiveTypeOnly ? "type" : "reexport",
            signature: `${name}:${sig}`,
            body: ""
          })
        }
        if (!effectiveTypeOnly) runtimeParts.push(sig)
        i = end
        continue
      }

      // export type Name = ...  |  export interface Name { ... }
      if (tokens[k]?.text === "type" || tokens[k]?.text === "interface") {
        const name = tokens[k + 1]?.value ?? "(anon-type)"
        const end = findStatementEnd(i)
        const sig = sliceText(tokens, i, end)
        exportsMap.set(name, { name, kind: "type", signature: sig, body: "" })
        i = end
        continue
      }

      // export default ...
      if (tokens[k]?.text === "default") {
        const end = findStatementEnd(i)
        const openBrace = tokens.slice(k, end).findIndex((t) => t.text === "{")
        const splitAt = openBrace >= 0 ? k + openBrace : end
        exportsMap.set("default", {
          name: "default",
          kind: "value",
          signature: sliceText(tokens, i, splitAt),
          body: sliceText(tokens, splitAt, end)
        })
        runtimeParts.push(sliceText(tokens, i, end))
        i = end
        continue
      }

      // export [async] [effect] function name(...)[: Ret] { body }
      let fk = k
      while (
        tokens[fk]?.text === "async" || tokens[fk]?.text === "effect" || tokens[fk]?.text === "abstract"
      ) {
        fk += 1
      }
      const kw = tokens[fk]?.text
      if (kw === "function" || kw === "class" || kw === "service" || kw === "error" || kw === "enum") {
        const name = tokens[fk + 1]?.value ?? "(anon)"
        const end = findStatementEnd(i)
        let bodyStart = end
        for (let m = fk + 2; m < end; m++) {
          if (tokens[m]!.text === "{") {
            bodyStart = m
            break
          }
        }
        const sig = kw === "service" || kw === "error" || kw === "enum"
          ? sliceText(tokens, i, end)
          : sliceText(tokens, i, bodyStart)
        const body = sliceText(tokens, bodyStart, end)
        exportsMap.set(name, { name, kind: "value", signature: sig, body })
        runtimeParts.push(sliceText(tokens, i, end))
        i = end
        continue
      }

      // export const|let|var name [: Type] = expr
      if (kw === "const" || kw === "let" || kw === "var") {
        const name = tokens[fk + 1]?.value ?? "(anon)"
        const end = findStatementEnd(i)
        let eqIdx = -1
        let pd = 0
        let ad = 0
        for (let m = fk + 2; m < end; m++) {
          const t = tokens[m]!.text
          if (t === "(") pd += 1
          else if (t === ")") pd = Math.max(0, pd - 1)
          else if (t === "<") ad += 1
          else if (t === ">") ad = Math.max(0, ad - 1)
          else if (t === "=" && pd === 0 && ad === 0) {
            eqIdx = m
            break
          }
        }
        let sig: string
        let body: string
        if (eqIdx === -1) {
          sig = sliceText(tokens, i, end)
          body = ""
        } else if (eqIdx > fk + 2 && tokens[fk + 2]?.text === ":") {
          // Explicit exported type annotation: signature is name + type; body is initializer
          sig = sliceText(tokens, i, eqIdx)
          body = sliceText(tokens, eqIdx + 1, end)
        } else {
          // Check arrow function initializer: `export const fn = (a: number): string => ...`
          let arrowIdx = -1
          let innerPd = 0
          let innerBd = 0
          for (let m = eqIdx + 1; m < end; m++) {
            const t = tokens[m]!.text
            if (t === "(") innerPd += 1
            else if (t === ")") innerPd = Math.max(0, innerPd - 1)
            else if (t === "{") innerBd += 1
            else if (t === "}") innerBd = Math.max(0, innerBd - 1)
            else if (t === "=>" && innerPd === 0 && innerBd === 0) {
              arrowIdx = m
              break
            }
          }
          if (arrowIdx !== -1) {
            sig = sliceText(tokens, i, arrowIdx + 1)
            body = sliceText(tokens, arrowIdx + 1, end)
          } else {
            sig = `export ${kw} ${name}`
            body = sliceText(tokens, eqIdx + 1, end)
          }
        }
        exportsMap.set(name, { name, kind: "value", signature: sig, body })
        runtimeParts.push(sliceText(tokens, i, end))
        i = end
        continue
      }
    }

    // Non-exported top-level type / interface declarations are excluded from runtimeFingerprint
    if (braceDepth === 0 && parenDepth === 0 && (tok.text === "type" || tok.text === "interface")) {
      const nextTok = tokens[i + 1]
      if (
        nextTok?.kind === "ident" &&
        (tok.text === "interface" || tokens[i + 2]?.text === "=" || tokens[i + 2]?.text === "<")
      ) {
        i = findStatementEnd(i)
        continue
      }
    }

    if (tok.text === "{") braceDepth += 1
    else if (tok.text === "}") braceDepth = Math.max(0, braceDepth - 1)
    else if (tok.text === "(") parenDepth += 1
    else if (tok.text === ")") parenDepth = Math.max(0, parenDepth - 1)
    runtimeParts.push(tok.text)
    i += 1
  }

  const references = new Set<string>()
  // Pass 2: scan every token (including inside exported function/class/const
  // bodies) for dynamic imports, require(), new URL(..., import.meta.url) and
  // namespace/default member reads.
  for (let j = 0; j < tokens.length; j++) {
    const tok = tokens[j]!
    const resolves = tok.text === "resolve" && tokens[j - 1]?.text === "." &&
      (tokens[j - 2]?.text === "require" || (j >= 4 && sliceText(tokens, j - 4, j) === "import . meta ."))
    if ((tok.text === "import" || tok.text === "require" || resolves) && tokens[j + 1]?.text === "(") {
      const arg = literalPath(tokens, j + 2)
      if (arg === undefined) hasOpenImport = true
      // The syntax cache needs no expression text for an unknown module.
      imports.push({
        specifier: arg ?? "",
        form: tok.text === "require" || tokens[j - 2]?.text === "require" ? "require" : "dynamic-import",
        typeOnly: false,
        dynamic: arg === undefined,
        names: new Set(),
        namespaceOrDefault: true
      })
    } else if (
      (tok.text === "import" && sliceText(tokens, j, j + 5) === "import . meta . glob") ||
      (tok.text === "createRequire" && tokens[j + 1]?.text === "(")
    ) {
      hasOpenImport = true
    } else if (tok.text === "new" && tokens[j + 1]?.text === "URL" && tokens[j + 2]?.text === "(") {
      const endCall = skipBalanced(tokens, j + 2, "(", ")")
      if (sliceText(tokens, j + 2, endCall).includes("import . meta . url")) {
        const path = modulePath(tokens, j)
        if (path === undefined) hasOpenImport = true
        else references.add(path)
      }
    } else if (
      (readers.has(tok.value) || (tok.text === "file" && tokens[j - 2]?.text === "Bun")) &&
      (tokens[j + 1]?.text === "(" || (tokens[j + 1]?.text === "]" && tokens[j + 2]?.text === "("))
    ) {
      const at = j + (tokens[j + 1]!.text === "(" ? 2 : 3)
      const literal = literalPath(tokens, at)
      const path = literal === undefined ? modulePath(tokens, at) : normalizePosix(literal)
      if (!path || literal?.startsWith("/")) hasOpenImport = true
      else references.add(path)
    } else if (
      (readers.has(tok.value) && ([".", "?.", "[", "="].includes(tokens[j - 1]?.text ?? "") ||
        tokens[j + 1]?.text === ":")) ||
      ((tok.text === "fs" || tok.text === "promises") && tokens[j + 1]?.text === "[" &&
        tokens[j + 2]?.kind !== "string")
    ) {
      // A reader passed by value, renamed by destructuring, or chosen by
      // computed property can read arbitrary files through the new binding.
      hasOpenImport = true
    } else if (tok.text === "join" || tok.text === "resolve") {
      const path = modulePath(tokens, j)
      if (path !== undefined) references.add(path)
    } else if (tok.kind === "ident") {
      const bound = bindingToImport.get(tok.value)
      if (bound !== undefined) {
        if (tokens[j + 1]?.text === "." && tokens[j + 2]?.kind === "ident") {
          bound.names.add(tokens[j + 2]!.value)
        } else if (tokens[j + 1]?.text === "[" && tokens[j + 2]?.kind === "string" && tokens[j + 3]?.text === "]") {
          bound.names.add(tokens[j + 2]!.value)
        }
      }
    }
  }

  for (const specifier of references) {
    imports.push({
      specifier,
      form: "reference",
      typeOnly: false,
      dynamic: false,
      names: new Set(),
      namespaceOrDefault: false
    })
  }
  return {
    normalizedCode,
    runtimeFingerprint: runtimeParts.join(" "),
    imports: imports.map((entry) => ({
      specifier: entry.specifier,
      form: entry.form,
      typeOnly: entry.typeOnly,
      dynamic: entry.dynamic,
      names: [...entry.names].sort(compareText),
      namespaceOrDefault: entry.namespaceOrDefault
    })),
    exports: exportsMap,
    hasOpenImport
  }
}
