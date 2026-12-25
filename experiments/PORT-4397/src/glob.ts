/**
 * Resource globs as automaton positions.
 *
 * The grammar is `@smthrs/capability`'s: `*` is any run of UTF-16 code units,
 * `?` is exactly one, everything else is itself, and a pattern ending in a
 * space and `*` also selects the text before that space.
 */

/** Any run of code units. */
export const STAR = -1
/** Exactly one code unit. */
export const ANY = -2

/** One compiled glob. A position is the index of the next element to match. */
export interface Glob {
  readonly text: string
  /** Literal code units, {@link STAR} and {@link ANY}; runs of `*` are one STAR. */
  readonly elements: ReadonlyArray<number>
  /** The position that also accepts under the bare-command rule, or -1. */
  readonly bare: number
}

/** Compiles one resource glob. */
export const compile = (text: string): Glob => {
  const elements: Array<number> = []
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (character === "*") {
      if (elements.at(-1) !== STAR) elements.push(STAR)
    } else {
      elements.push(character === "?" ? ANY : text.charCodeAt(index))
    }
  }
  // Read from the text, not the elements: `npm **` does not select `npm`.
  return { text, elements, bare: text.endsWith(" *") ? elements.length - 2 : -1 }
}

/**
 * The names an action's operations can have, as an automaton over code units.
 * A resource outside it is one the kernel never asks about.
 */
export interface Naming {
  readonly id: "text" | "path" | "host" | "origin"
  readonly start: number
  /** The code units {@link Naming.step} tells apart from every other one. */
  readonly units: ReadonlyArray<number>
  /** The state after one more code unit, or {@link DEAD}. */
  readonly step: (state: number, unit: number) => number
  /** Whether a name may end here. */
  readonly ends: (state: number) => boolean
}

/** No name continues from here. */
export const DEAD = -1

const code = (text: string): number => text.charCodeAt(0)
const SLASH = code("/")
const DOT = code(".")
const COLON = code(":")

/** Any text: command lines, change ids, model names. */
export const text: Naming = { id: "text", start: 0, units: [], step: () => 0, ends: () => true }

const Path = { start: 0, root: 1, segment: 2, dot: 3, dots: 4, name: 5 } as const

/** `fs:*`: an absolute path with no `.`, `..` or empty segment. `evaluate` denies any other absolute path. */
export const path: Naming = {
  id: "path",
  start: Path.start,
  units: [SLASH, DOT],
  step: (state, unit) => {
    if (state === Path.start) return unit === SLASH ? Path.root : DEAD
    if (unit === SLASH) return state === Path.name ? Path.segment : DEAD
    if (unit !== DOT || state === Path.name || state === Path.dots) return Path.name
    return state === Path.dot ? Path.dots : Path.dot
  },
  ends: (state) => state === Path.name || state === Path.root
}

const secure = "https"
// States 0 to 5 count how much of `https` has been read.
const Host = { name: 6, secureColon: 7, colon: 8, slash: 9, slashes: 10, rest: 11 } as const

const forbidden = new Set([..."#%<>?@\\^|"].map(code))

const web = (id: "host" | "origin"): Naming => ({
  id,
  start: 0,
  units: [SLASH, COLON, ...[...new Set(secure)].map(code)],
  step: (state, unit) => {
    // A URL host is lowercased before it is checked, and cannot hold these at all.
    if ((unit >= 65 && unit <= 90) || unit <= 32 || forbidden.has(unit)) return DEAD
    if (unit === SLASH) {
      if (state === Host.colon || (state === Host.secureColon && id === "origin")) return Host.slash
      return state === Host.slash ? Host.slashes : DEAD
    }
    if (state === Host.slash || (state === 0 && unit === COLON)) return DEAD
    if (state >= Host.slashes) return Host.rest
    // `name:` was a host and this is its port, which an origin has only after its scheme.
    if (state >= Host.secureColon) return id === "origin" ? DEAD : Host.rest
    if (unit === COLON) return state === secure.length ? Host.secureColon : Host.colon
    return unit === secure.charCodeAt(state) ? state + 1 : Host.name
  },
  ends: (state) => state === Host.rest || (id === "host" && state > 0 && state <= Host.name)
})

/** `net:get` and `net:post`: `host[:port]` for https, `scheme://host[:port]` for anything else. Never a path. */
export const host: Naming = web("host")
/** `net:private`: `scheme://host[:port]`, https included. */
export const origin: Naming = web("origin")
