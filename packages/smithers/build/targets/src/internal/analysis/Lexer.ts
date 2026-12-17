/**
 * Tokenize TypeScript, JavaScript and VibeLang snapshots.
 *
 * @since 1.0.0
 */

const CODE_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vibe", ".vibex"])

/**
 * Whether `path` is a TypeScript, JavaScript or VibeLang source module
 * supported by the syntax analyzer.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const isAnalyzableCodeFile = (path: string): boolean => {
  const dot = path.lastIndexOf(".")
  if (dot <= 0) return false
  return CODE_EXT.has(path.slice(dot).toLowerCase())
}

/**
 * One significant source token.
 * @private
 * @since 1.0.0
 */
export interface SyntaxToken {
  readonly kind: "ident" | "string" | "number" | "punct" | "template"
  readonly text: string
  readonly value: string
}

const REGEX_PRECEDERS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "instanceof",
  "new",
  "yield",
  "await",
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "?",
  "=",
  "+=",
  "-=",
  "*=",
  "/=",
  "&&",
  "||",
  "??",
  "!",
  "~",
  "==",
  "!=",
  "===",
  "!==",
  "<",
  ">",
  "<=",
  ">=",
  "+",
  "-",
  "*",
  "%",
  "=>",
  "|"
])

const isIdentStart = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36

const isIdentPart = (code: number): boolean => isIdentStart(code) || (code >= 48 && code <= 57)

/**
 * Comment- and whitespace-free lexer for TypeScript, JavaScript and VibeLang.
 * Properly handles line/block comments, strings, nested template literals and
 * regex literals so imports and exports inside comments or strings never fire.
 * @private
 * @since 1.0.0
 */
export const tokenizeSource = (source: string): ReadonlyArray<SyntaxToken> => {
  const tokens: Array<SyntaxToken> = []
  const len = source.length
  const templateBraceDepth: Array<number> = []
  let i = 0

  const readString = (quote: string): { readonly raw: string; readonly unescaped: string } => {
    const start = i
    i += 1
    let unescaped = ""
    while (i < len) {
      const ch = source[i]!
      if (ch === "\\") {
        if (i + 1 < len) unescaped += source[i + 1]!
        i += 2
        continue
      }
      if (ch === quote) {
        i += 1
        break
      }
      unescaped += ch
      i += 1
    }
    return { raw: source.slice(start, i), unescaped }
  }

  const readTemplateChunk = (): void => {
    const start = i
    i += 1
    let value = ""
    while (i < len) {
      const ch = source[i]!
      if (ch === "\\") {
        if (i + 1 < len) value += source[i + 1]!
        i += 2
        continue
      }
      if (ch === "`") {
        i += 1
        tokens.push({ kind: "template", text: source.slice(start, i), value })
        return
      }
      if (ch === "$" && source[i + 1] === "{") {
        tokens.push({ kind: "template", text: source.slice(start, i + 2), value })
        i += 2
        templateBraceDepth.push(0)
        return
      }
      value += ch
      i += 1
    }
    tokens.push({ kind: "template", text: source.slice(start, i), value })
  }

  while (i < len) {
    const ch = source[i]!
    const code = source.charCodeAt(i)
    if (code <= 32) {
      i += 1
      continue
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2
      while (i < len && source[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) i += 1
      i = Math.min(len, i + 2)
      continue
    }
    if (ch === "'" || ch === "\"") {
      const str = readString(ch)
      tokens.push({ kind: "string", text: str.raw, value: str.unescaped })
      continue
    }
    if (ch === "`") {
      readTemplateChunk()
      continue
    }
    if (ch === "}" && templateBraceDepth.length > 0 && templateBraceDepth[templateBraceDepth.length - 1] === 0) {
      templateBraceDepth.pop()
      readTemplateChunk()
      continue
    }
    if (ch === "/") {
      const prev = tokens[tokens.length - 1]
      const canBeRegex = prev === undefined || REGEX_PRECEDERS.has(prev.text)
      if (canBeRegex) {
        const start = i
        i += 1
        let inClass = false
        while (i < len) {
          const cur = source[i]!
          if (cur === "\\") {
            i += 2
            continue
          }
          if (cur === "[") inClass = true
          else if (cur === "]") inClass = false
          else if (cur === "/" && !inClass) {
            i += 1
            while (i < len && isIdentStart(source.charCodeAt(i))) i += 1
            break
          } else if (cur === "\n") {
            break
          }
          i += 1
        }
        const raw = source.slice(start, i)
        tokens.push({ kind: "string", text: raw, value: raw })
        continue
      }
    }
    if (isIdentStart(code)) {
      const start = i
      i += 1
      while (i < len && isIdentPart(source.charCodeAt(i))) i += 1
      const word = source.slice(start, i)
      tokens.push({ kind: "ident", text: word, value: word })
      continue
    }
    if (code >= 48 && code <= 57) {
      const start = i
      i += 1
      while (i < len && /[0-9a-zA-Z_.]/.test(source[i]!)) i += 1
      const num = source.slice(start, i)
      tokens.push({ kind: "number", text: num, value: num })
      continue
    }
    if (ch === "{" && templateBraceDepth.length > 0) {
      templateBraceDepth[templateBraceDepth.length - 1] = templateBraceDepth[templateBraceDepth.length - 1]! + 1
    } else if (ch === "}" && templateBraceDepth.length > 0) {
      templateBraceDepth[templateBraceDepth.length - 1] = templateBraceDepth[templateBraceDepth.length - 1]! - 1
    }
    const three = source.slice(i, i + 3)
    if (three === "===" || three === "!==" || three === "...") {
      tokens.push({ kind: "punct", text: three, value: three })
      i += 3
      continue
    }
    const two = source.slice(i, i + 2)
    if (
      two === "=>" || two === "?." || two === "&&" || two === "||" || two === "??" ||
      two === "==" || two === "!=" || two === "<=" || two === ">=" ||
      two === "+=" || two === "-=" || two === "*=" || two === "/="
    ) {
      tokens.push({ kind: "punct", text: two, value: two })
      i += 2
      continue
    }
    tokens.push({ kind: "punct", text: ch, value: ch })
    i += 1
  }
  return tokens
}
