/** One header of a rule. `value` is `undefined` for `! Name`, which removes what an earlier rule set. */
interface HeaderLine {
  readonly name: string
  readonly value: string | undefined
}

interface HeaderRule {
  readonly pattern: RegExp
  readonly lines: ReadonlyArray<HeaderLine>
}

const escape = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")

/** `/assets/*` and `/:name` as Cloudflare reads them: `*` is any text, `:name` is any text without a slash. */
const toPattern = (path: string): RegExp =>
  new RegExp(`^${path.split("*").map((part) => part.split(/:[A-Za-z]\w*/).map(escape).join("[^/]+")).join(".*")}$`)

/** Reads a Cloudflare static-assets `_headers` file: a path on its own line, then its headers, each on an indented line. */
export const parseHeaders = (source: string): ReadonlyArray<HeaderRule> => {
  const rules: Array<{ pattern: RegExp; lines: Array<HeaderLine> }> = []
  for (const [index, raw] of source.split("\n").entries()) {
    const line = raw.trim()
    if (line === "" || line.startsWith("#")) continue
    if (!/^\s/.test(raw)) {
      rules.push({ pattern: toPattern(line), lines: [] })
      continue
    }
    const rule = rules.at(-1)
    if (rule === undefined) throw new Error(`_headers line ${index + 1}: a header before any path`)
    if (line.startsWith("!")) {
      rule.lines.push({ name: line.slice(1).trim().toLowerCase(), value: undefined })
      continue
    }
    const colon = line.indexOf(":")
    if (colon < 1) throw new Error(`_headers line ${index + 1}: not a header: ${line}`)
    rule.lines.push({ name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1).trim() })
  }
  return rules
}

/** The headers `path` gets. Every matching rule applies in order, and a name set twice keeps both values. */
export const headersFor = (rules: ReadonlyArray<HeaderRule>, path: string): ReadonlyMap<string, string> => {
  const headers = new Map<string, string>()
  for (const rule of rules) {
    if (!rule.pattern.test(path)) continue
    for (const { name, value } of rule.lines) {
      if (value === undefined) headers.delete(name)
      else headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value)
    }
  }
  return headers
}
