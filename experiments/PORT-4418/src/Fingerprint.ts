/**
 * Which failures are the same problem.
 *
 * Two pure functions, no state and no I/O:
 *
 * - `shapeOf` turns one failure message into a shape: the words that name the
 *   problem stay, the parts that name the occurrence (ids, times, addresses,
 *   directories, quantities) become placeholders.
 * - `consolidate` joins shapes that differ in one word when that word took
 *   many values, which is how a name such as a user or a table shows itself.
 *
 * Both depend only on their input, never on the order failures arrived in, so
 * an index kept up to date run by run and one rebuilt from the recorded
 * history give the same answer.
 *
 * Joining two different problems makes a person resume runs that were not
 * fixed; splitting one problem only shows it as two lines. Where the two pull
 * apart these rules prefer to split.
 */

/** Changes whenever a rule below changes the shape of any message. An index built under another value is rebuilt. */
export const version = "1"

const maximumCharacters = 4096
const maximumLines = 4
const maximumTokens = 48

/** How many different words one place in a message must have held before it counts as a name. */
export const slotThreshold = 5

/** Stands for a place `consolidate` found to hold a name. */
export const slot = "<*>"

const ansi = /\u001b\[[0-9;]*[A-Za-z]/g
const stackFrame = /^at\s.+(?::\d+|\)|native)$/
const url = /\b([a-z][a-z0-9+.-]{1,15}):\/\/([^\s/?#'"`)>\]]{1,255})([^\s'"`)>\]]{0,1024})/gi
const email = /\b[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,4}\b/g
const uuid = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const instant = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g
const clock = /\b\d{1,2}:\d{2}:\d{2}(?:\.\d{1,9})?\b/g
const address = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b(?::(\d{1,5})\b)?/g
const object = /\{[^{}]{0,1024}["':][^{}]{0,1024}\}/g
const phrase = /(^|[\s(=:,[{])(["`])([^"`\n]{1,1024})\2(?=$|[\s).,;:!?\]}])/g
const file = /(^|[\s'"`(=:[])((?:[A-Za-z]:|~|\.{1,2})?[\\/](?!\/))([^\s'"`):,;\]]{1,1024})/g
const word = /[A-Za-z0-9_-]*\d[A-Za-z0-9_-]*(?:[.,]\d+)*/g

/** A number after one of these words says which problem it is: an HTTP status, an exit code, a port. */
const naming = /(?:status|code|http(?:\/\d(?:\.\d)?)?|exit|exited|errno|port|signal|sqlstate|error)["']?\s{0,2}[:=#(]?\s{0,2}$/i

/** A number from 400 to 599 after one of these words is an HTTP status. */
const answering = /(?:failed|returned|responded|responded with|answered|got|received|response)["']?\s{0,2}[:=(]?\s{0,2}$/i

/** An error catalogue's own number, such as `TS2345` or `ORA-00942`. A ticket or order id can look the same; `consolidate` joins those. */
const catalogued = /^[A-Z]{1,6}-?\d{3,5}$/

/** The first port a system hands out for the calling side of a connection, which names nothing. */
const firstEphemeralPort = 32768

const maskWord = (text: string): string => {
  if (catalogued.test(text)) return text
  if (/^\d+(?:[.,]\d+)*$/.test(text)) return "#"
  if (/^0x[0-9a-f]+$/i.test(text) || /^[0-9a-f]{7,}$/i.test(text)) return "<id>"
  const prefixed = /^([A-Za-z]+[_-])([A-Za-z0-9_-]{6,})$/.exec(text)
  if (prefixed !== null && /\d/.test(prefixed[2]!) && /[A-Za-z]/.test(prefixed[2]!)) return `${prefixed[1]}<id>`
  if (text.length >= 12 && (text.match(/\d/g)?.length ?? 0) >= 3 && /[A-Za-z]/.test(text)) return "<id>"
  return text.replace(/\d+(?:[.,]\d+)*/g, "#")
}

const names = (digits: string, before: string): boolean =>
  /^\d{1,5}$/.test(digits) && (naming.test(before) || (/^[45]\d\d$/.test(digits) && answering.test(before)))

/** Masks each word holding a digit, except a number the words before it say is a name. */
const maskWords = (text: string): string =>
  text.replace(word, (match, offset: number) =>
    names(match, text.slice(Math.max(0, offset - 24), offset)) ? match : maskWord(match))

const maskSegment = (segment: string): string => /^v\d{1,2}$/.test(segment) ? segment : maskWords(segment)

const maskUrl = (_: string, scheme: string, authority: string, rest: string): string => {
  const host = maskWords(authority.slice(authority.lastIndexOf("@") + 1).replace(address, "<ip>").replace(/:\d+$/, ""))
  const port = /:(\d{1,5})$/.exec(authority)?.[1]
  const path = rest.split(/[?#]/, 1)[0]!.replace(/[.,;:]+$/, "").split("/").filter((part) => part !== "").map(maskSegment)
  return `${scheme.toLowerCase()}://${host}${keptPort(port)}${path.length === 0 ? "" : `/${path.join("/")}`}`
}

const keptPort = (port: string | undefined): string =>
  port === undefined ? "" : Number(port) < firstEphemeralPort ? `:port-${port}` : ":#"

const maskFile = (_: string, before: string, _root: string, rest: string): string => {
  const parts = rest.split(/[\\/]/).filter((part) => part !== "")
  const name = maskWords(parts.at(-1) ?? "")
  return `${before}${parts.length > 1 ? "<dir>/" : "/"}${name}`
}

/** A port written by `keptPort`, kept from the word rule until the end. */
const portMark = /:port-(\d{1,5})/g

/**
 * The shape of one failure message. Runs in time linear in the first
 * 4,096 characters and reads no further.
 */
export const shapeOf = (message: string): string => {
  const lines: Array<string> = []
  for (const raw of message.slice(0, maximumCharacters).replace(ansi, "").split(/\r?\n/)) {
    const line = raw.trim()
    if (line === "" || stackFrame.test(line)) continue
    lines.push(line)
    if (lines.length === maximumLines) break
  }
  const ports: Array<string> = []
  const keep = (_: string, port: string) => `:<port${"i".repeat(ports.push(port))}>`
  const masked = maskWords(
    lines.join(" | ")
      .replace(url, maskUrl)
      .replace(email, "<email>")
      .replace(uuid, "<id>")
      .replace(instant, "<time>")
      .replace(clock, "<time>")
      .replace(address, (_, port: string | undefined) => `<ip>${keptPort(port)}`)
      .replace(object, "<object>")
      .replace(phrase, (match, before: string, quote: string, inside: string) =>
        inside.trim().split(/\s+/).length >= 4 ? `${before}${quote}<text>${quote}` : match)
      .replace(file, maskFile)
      .replace(portMark, keep)
  ).replace(/:<port(i+)>/g, (_, marks: string) => `:${ports[marks.length - 1]}`)
  const tokens = masked.split(/\s+/).filter((token) => token !== "")
  return tokens.length > maximumTokens
    ? `${tokens.slice(0, maximumTokens).join(" ")} …`
    : tokens.join(" ")
}

/** One distinct failure: the step and error tag it came from, and its message's shape. */
export interface Shape {
  readonly action: string
  readonly tag: string
  readonly text: string
}

/** Shapes that are one problem, and the text a person reads for it. */
export interface Group {
  readonly action: string
  readonly tag: string
  readonly text: string
  /** Positions in the input of `consolidate`, ascending. */
  readonly members: ReadonlyArray<number>
}

const separator = "\u0000"

/** What a masked id leaves around itself, or `undefined` for a word without one. */
const aroundId = (token: string): readonly [string, string] | undefined => {
  const at = token.indexOf("<id>")
  return at === -1 ? undefined : [token.slice(0, at), token.slice(at + 4)]
}

/**
 * Joins shapes of the same step and tag that differ in exactly one word, when
 * that word took at least `slotThreshold` different values, or when it is a
 * masked id in one and fits around that id in the other (`out-<id>` and
 * `out-abcdef`, an id that happened to have no digit). Joining is transitive.
 * The result does not depend on the order of `shapes`.
 */
export const consolidate = (shapes: ReadonlyArray<Shape>, threshold = slotThreshold): ReadonlyArray<Group> => {
  const parent = shapes.map((_, index) => index)
  const find = (index: number): number => {
    let root = index
    while (parent[root] !== root) root = parent[root]!
    while (parent[index] !== root) {
      const next = parent[index]!
      parent[index] = root
      index = next
    }
    return root
  }
  // Only shapes with the same step, tag and word count can differ in one word.
  const buckets = new Map<string, Array<number>>()
  const words = shapes.map((shape, index) => {
    const tokens = shape.text.split(" ")
    const key = [shape.action, shape.tag, tokens.length].join(separator)
    const bucket = buckets.get(key)
    if (bucket === undefined) buckets.set(key, [index])
    else bucket.push(index)
    return tokens
  })
  for (const bucket of buckets.values()) {
    if (bucket.length < 2 || threshold === Infinity) continue
    const length = words[bucket[0]!]!.length
    for (let position = 0; position < length; position++) {
      const alike = new Map<string, Array<number>>()
      for (const index of bucket) {
        const tokens = words[index]!
        const key = tokens.slice(0, position).join(" ") + separator + tokens.slice(position + 1).join(" ")
        const found = alike.get(key)
        if (found === undefined) alike.set(key, [index])
        else found.push(index)
      }
      for (const members of alike.values()) {
        if (members.length >= threshold) {
          const root = find(members[0]!)
          for (const member of members) parent[find(member)] = root
          continue
        }
        if (members.length === 1) continue
        for (const member of members) {
          const around = aroundId(words[member]![position]!)
          if (around === undefined) continue
          for (const other of members) {
            const token = words[other]![position]!
            if (token.length > around[0].length + around[1].length && token.startsWith(around[0]) && token.endsWith(around[1])) {
              parent[find(other)] = find(member)
            }
          }
        }
      }
    }
  }
  const groups = new Map<number, Array<number>>()
  shapes.forEach((_, index) => {
    const root = find(index)
    const group = groups.get(root)
    if (group === undefined) groups.set(root, [index])
    else group.push(index)
  })
  return [...groups.values()].map((members) => {
    const { action, tag } = shapes[members[0]!]!
    const text = [...words[members[0]!]!]
    for (const member of members) {
      words[member]!.forEach((token, position) => {
        if (text[position] !== token) text[position] = slot
      })
    }
    return { action, tag, text: text.join(" "), members }
  })
}
