/** Planted canaries: how they are made, and how a leak of one is found. */
import { createHash } from "node:crypto"

/** One planted private value. `core` is the random part no public text can contain by chance. */
export interface Canary {
  readonly kind: "person" | "tool" | "path" | "token" | "account" | "site"
  readonly core: string
}

/** A seeded generator (mulberry32), so a set of canaries is reproducible from its name. */
export const random = (seed: string): (below: number) => number => {
  let state = createHash("sha256").update(seed).digest().readUInt32LE(0)
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % below
  }
}

const letters = "abcdefghijklmnopqrstuvwxyz"
const digits = "0123456789"
const draw = (next: (below: number) => number, alphabet: string, length: number): string =>
  Array.from({ length }, () => alphabet[next(alphabet.length)]).join("")

/** Six canaries for one session. Lengths vary, so a length that crossed the boundary would show between two sets. */
export const plant = (set: string, session: string): Readonly<Record<Canary["kind"], Canary>> => {
  const next = random(`${set}/${session}`)
  const word = (kind: Canary["kind"]): Canary => ({ kind, core: draw(next, letters, 10 + next(9)) })
  return {
    person: word("person"),
    tool: word("tool"),
    path: word("path"),
    token: { kind: "token", core: draw(next, letters + digits, 20 + next(13)) },
    // Leading 1-9 and at most 15 digits: it must survive as a JSON number.
    account: { kind: "account", core: `${1 + next(9)}${draw(next, digits, 9 + next(5))}` },
    site: word("site")
  }
}

const window = 6
const percent = (text: string): string => [...Buffer.from(text)].map((byte) => `%${byte.toString(16)}`).join("")

/** Every form of a canary the scan looks for: any six characters of it, and whole-value encodings and digests. */
const forms = (core: string): ReadonlyArray<string> => {
  const variants = [core, core.toUpperCase(), core[0]!.toUpperCase() + core.slice(1)]
  return [
    ...Array.from({ length: core.length - window + 1 }, (_, at) => core.slice(at, at + window)),
    [...core].reverse().join("").slice(0, window),
    ...variants.flatMap((text) => {
      const bytes = Buffer.from(text)
      return [
        bytes.toString("hex"),
        percent(text),
        // Base64 of the value at each of the three byte alignments, without the characters its neighbours decide.
        ...[0, 1, 2].map((shift) =>
          Buffer.concat([Buffer.alloc(shift), bytes]).toString("base64").slice(shift === 0 ? 0 : 4, -4)
        ),
        ...["md5", "sha1", "sha256", "sha512"].map((name) => createHash(name).update(text).digest("hex").slice(0, 16))
      ]
    })
  ]
}

/** The canaries `text` discloses, in any form the scan knows. */
export const leaked = (text: string, canaries: ReadonlyArray<Canary>): ReadonlyArray<Canary> => {
  const lower = text.toLowerCase()
  // Separators removed, so a value split by punctuation, escapes or line breaks still matches.
  const squeezed = lower.replace(/[^a-z0-9]/g, "")
  return canaries.filter(({ core }) =>
    forms(core).some((form) => text.includes(form) || lower.includes(form.toLowerCase())) ||
    squeezed.includes(core)
  )
}
