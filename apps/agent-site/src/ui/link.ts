import { DEFAULT_PORT, formatPairing, isCode } from "../bridge/Wire.ts"

/** Where a visitor's bridge listens, and the code that pairs this page with it. */
export interface Target {
  readonly port: number
  readonly code: string
}

const PREFIX = "#connect="

/** Reads `<port>.<code>` as the bridge prints it. Anything else is null. */
const parse = (text: string): Target | null => {
  const [, port, code = ""] = /^([1-9]\d{0,4})\.(.+)$/.exec(text) ?? []
  return Number(port) <= 65_535 && isCode(code) ? { port: Number(port), code } : null
}

/** Reads what a visitor put in the box: `<port>.<code>`, a code alone for the usual port, or the whole link. */
export const parseTyped = (typed: string): Target | null => {
  const text = typed.trim()
  if (isCode(text)) return { port: DEFAULT_PORT, code: text }
  const link = text.indexOf(PREFIX)
  return parse(link === -1 ? text : text.slice(link + PREFIX.length))
}

/**
 * Takes a `#connect=<port>.<code>` link out of the address bar and returns what the box then holds, or null when it
 * can't be read. The link goes either way, so its code stays out of the visitor's history and of anything they copy.
 */
export const takeLink = ({ history, location }: Pick<Window, "history" | "location">): string | null => {
  if (!location.hash.startsWith(PREFIX)) return null
  const target = parse(location.hash.slice(PREFIX.length))
  history.replaceState(null, "", location.pathname + location.search)
  return target === null ? null : formatPairing(target)
}
