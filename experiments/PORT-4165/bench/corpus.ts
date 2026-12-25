/**
 * A deterministic issue tracker made of real prose: the markdown of a Smithers checkout, cut into issues and comments.
 *
 * The counts and byte totals follow decision 0116's production measurement of `smithersai/smithers`: 3,845 items in
 * 8,238,476 bytes and 8,061 comments in 8,969,563 bytes. Text sizes are log-normal, so a few rows are very long.
 * Nothing here is a real issue. `scale` multiplies the counts.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

export interface Item {
  readonly id: string
  readonly number: number
  readonly kind: "issue" | "pull"
  readonly title: string
  readonly body: string
  readonly state: "open" | "closed"
  readonly createdAt: string
  readonly updatedAt: string
  readonly deletedAt: string | null
}
export interface Comment {
  readonly id: string
  readonly itemId: string
  readonly authorLogin: string
  readonly body: string
  readonly createdAt: string
  readonly deletedAt: string | null
}
export interface Corpus {
  readonly items: ReadonlyArray<Item>
  readonly comments: ReadonlyArray<Comment>
}
export type Kind = "title" | "body" | "comment" | "fragment" | "absent"
export interface Question {
  readonly kind: Kind
  readonly text: string
  /** The issue the person remembers; none for a question nothing answers. */
  readonly target: number | null
  /** Every item number a plain read of all the text finds, sorted. */
  readonly truth: ReadonlyArray<number>
}

/** Mulberry32: the same seed gives the same corpus and questions on every machine. */
export const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const markdown = (directory: string, out: Array<string> = []): Array<string> => {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
    if (entry.name === "node_modules" || entry.name === "experiments") continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) markdown(path, out)
    else if (entry.isFile() && entry.name.endsWith(".md")) out.push(path)
  }
  return out
}

export const ITEMS = 3845
export const COMMENTS = 8061

export const make = (checkout: string, scale = 1): Corpus => {
  const next = random(4165)
  const blocks = [
    ...new Set(
      markdown(checkout).flatMap((path) => readFileSync(path, "utf8").split(/\n\s*\n/)).map((block) => block.trim())
        .filter((block) => block.length >= 40 && block.length <= 8000)
    )
  ]
  if (blocks.length < 1000) throw new Error(`too little markdown under ${checkout}`)
  const shuffle = () => {
    for (let i = blocks.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1))
      ;[blocks[i], blocks[j]] = [blocks[j]!, blocks[i]!]
    }
  }
  shuffle()
  let at = 0
  const block = () => {
    if (at === blocks.length) {
      shuffle()
      at = 0
    }
    return blocks[at++]!
  }
  const text = (mean: number) => {
    const normal = Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next())
    const size = Math.min(60_000, Math.exp(Math.log(mean) - 0.5 + normal))
    let out = block()
    while (out.length < size) out += `\n\n${block()}`
    return out.slice(0, Math.max(40, Math.ceil(size)))
  }
  const titleOf = (body: string) => body.replace(/[#*`|>\[\]_]/g, " ").split(/\s+/).filter(Boolean).slice(0, 9).join(" ")
  const day = (n: number) => new Date(Date.UTC(2025, 0, 1) + n * 3_600_000).toISOString()
  const items = Array.from({ length: Math.round(ITEMS * scale) }, (_, i): Item => ({
    id: `i${i + 1}`,
    number: i + 1,
    kind: i % 3 === 2 ? "pull" : "issue",
    title: titleOf(block()).slice(0, 120),
    body: text(1750),
    state: next() < 0.7 ? "closed" : "open",
    createdAt: day(i),
    updatedAt: day(i + 200),
    deletedAt: null
  }))
  const comments = Array.from({ length: Math.round(COMMENTS * scale) }, (_, i): Comment => ({
    id: `c${i + 1}`,
    itemId: items[Math.floor(next() * items.length)]!.id,
    authorLogin: `person-${Math.floor(next() * 40)}`,
    body: text(850),
    createdAt: day(i),
    deletedAt: null
  }))
  return { items, comments }
}

export const wordsOf = (text: string): ReadonlyArray<string> => text.toLowerCase().split(/\s+/).filter(Boolean)

/** The answer key: a plain read of every title, body and comment, sharing no code with any arm under test. */
export const truth = (corpus: Corpus) => {
  const texts: Array<readonly [number, string]> = []
  const numbers = new Map(corpus.items.map((item) => [item.id, item.number]))
  for (const item of corpus.items) texts.push([item.number, `${item.title} #${item.number}\n${item.body}`.toLowerCase()])
  for (const comment of corpus.comments) texts.push([numbers.get(comment.itemId)!, comment.body.toLowerCase()])
  return (question: string): ReadonlyArray<number> => {
    const words = wordsOf(question)
    const found = new Set<number>()
    for (const [number, text] of texts) if (words.every((word) => text.includes(word))) found.add(number)
    return [...found].sort((a, b) => a - b)
  }
}

/** Questions a person could ask: each names an item, and finds it among at most `most` by a full read. */
export const questions = (corpus: Corpus, each: number, most = 10): ReadonlyArray<Question> => {
  const next = random(7)
  const answer = truth(corpus)
  const pick = <A>(from: ReadonlyArray<A>) => from[Math.floor(next() * from.length)]!
  const phrase = (text: string, size: number) => {
    const words = text.split(/\s+/).filter((word) => /^[\p{L}\p{N}][\p{L}\p{N}'-]{2,}$/u.test(word))
    if (words.length < size) return undefined
    const from = Math.floor(next() * (words.length - size + 1))
    return words.slice(from, from + size).join(" ")
  }
  // A person who remembers `sqlite` from `SharedSqliteWorker`: a hump inside a longer identifier, with a word near it.
  const fragment = (text: string) => {
    const names = text.match(/\b[a-z]+(?:[A-Z][a-z]{4,}){1,}[A-Za-z]*\b/g)
    if (names === null) return undefined
    const humps = pick(names).match(/[A-Z][a-z]{4,}/g)!
    const beside = phrase(text, 1)
    return beside === undefined ? undefined : `${pick(humps).toLowerCase()} ${beside}`
  }
  const numbers = new Map(corpus.items.map((item) => [item.id, item.number]))
  const titles = new Map(corpus.items.map((item) => [item.number, item.title.toLowerCase()]))
  const out: Array<Question> = []
  const fill = (kind: Kind, ask: () => { readonly text: string | undefined; readonly target: number }) => {
    let made = 0
    while (made < each) {
      const { text, target } = ask()
      if (text === undefined) continue
      // The text kinds are only questions a title can't answer: that is what they measure.
      if (kind !== "title" && wordsOf(text).every((word) => titles.get(target)!.includes(word))) continue
      const found = answer(text)
      if (found.length === 0 || found.length > most) continue
      out.push({ kind, text, target, truth: found })
      made++
    }
  }
  fill("title", () => {
    const item = pick(corpus.items)
    return { text: phrase(item.title, 3), target: item.number }
  })
  fill("body", () => {
    const item = pick(corpus.items)
    return { text: phrase(item.body, 3), target: item.number }
  })
  fill("comment", () => {
    const comment = pick(corpus.comments)
    return { text: phrase(comment.body, 3), target: numbers.get(comment.itemId)! }
  })
  fill("fragment", () => {
    const comment = pick(corpus.comments)
    return { text: fragment(comment.body), target: numbers.get(comment.itemId)! }
  })
  for (let i = 0; i < each; i++) {
    const text = Array.from({ length: 9 }, () => "bcdfghjkqvwxz"[Math.floor(next() * 13)]).join("")
    if (answer(text).length > 0) throw new Error("an absent question has an answer")
    out.push({ kind: "absent", text, target: null, truth: [] })
  }
  return out
}
