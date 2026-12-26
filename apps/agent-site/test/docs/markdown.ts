import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const root = fileURLToPath(new URL("../../../../", import.meta.url))
export const app = join(root, "apps/agent-site")
export const GUIDE = "packages/smithers/agent/docs/guides/connect-your-agent.md"
export const INDEX = "packages/smithers/agent/docs/README.md"
export const APP_README = "apps/agent-site/README.md"

export const read = (path: string): string => readFileSync(join(root, path), "utf8")

/** GitHub's heading anchor, without its suffix for repeated headings, which these pages don't have. */
export const slug = (heading: string): string =>
  heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-")

const withoutFences = (text: string): string => text.replace(/^```[\s\S]*?^```$/gm, "")

export const headings = (text: string): ReadonlyArray<string> =>
  [...withoutFences(text).matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => match[1]!)

/** The text under one `##` or `###` heading, up to the next heading of its level or above. */
export const section = (text: string, heading: string): string => {
  const lines = text.split("\n")
  let fenced = false
  let level = 0
  const found: Array<string> = []
  for (const line of lines) {
    if (line.startsWith("```")) fenced = !fenced
    const match = fenced ? null : /^(#{1,6})\s+(.+)$/.exec(line)
    if (match !== null && level > 0 && match[1]!.length <= level) break
    if (level > 0) found.push(line)
    if (match !== null && match[2] === heading) level = match[1]!.length
  }
  if (level === 0) throw new Error(`no heading "${heading}"`)
  return found.join("\n")
}

/** The first table in `text`: its rows below the header, each cell trimmed. */
export const table = (text: string): ReadonlyArray<ReadonlyArray<string>> => {
  const lines = text.split("\n")
  const rule = lines.findIndex((line) => /^\|(?:\s*:?-+:?\s*\|)+$/.test(line))
  if (rule < 1) throw new Error("no table")
  const rows: Array<ReadonlyArray<string>> = []
  for (const line of lines.slice(rule + 1)) {
    if (!line.startsWith("|")) break
    rows.push(line.slice(1, -1).split("|").map((cell) => cell.trim()))
  }
  return rows
}

export const code = (cell: string): string => {
  const match = /`([^`]+)`/.exec(cell)
  if (match === null) throw new Error(`no code in "${cell}"`)
  return match[1]!
}

export interface Fence {
  readonly language: string
  readonly body: string
}

/** Every fenced block, with the indentation of the list item it sits in removed. */
export const fences = (text: string): ReadonlyArray<Fence> =>
  [...text.matchAll(/^( *)```(\w*)\n([\s\S]*?)^\1```$/gm)].map((match) => ({
    language: match[2]!,
    body: match[3]!.split("\n").map((line) => line.startsWith(match[1]!) ? line.slice(match[1]!.length) : line).join("\n").trimEnd()
  }))

const BLOB = "https://github.com/smithersai/smithers/"

/**
 * The links of one page that name something in this repository, relative or as a
 * GitHub `main` URL, and that don't resolve in this checkout.
 */
export const brokenLinks = (path: string): ReadonlyArray<string> => {
  const text = withoutFences(read(path))
  const targets = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]!)
  return targets.filter((target) => {
    const github = /^(?:blob|tree)\/main\/(.+)$/.exec(target.startsWith(BLOB) ? target.slice(BLOB.length) : "")
    if (github === null && /^[a-z]+:|^\//.test(target)) return false
    const [file, anchor] = (github?.[1] ?? target).split("#") as [string, string | undefined]
    const absolute = github !== null ? join(root, file) : file === "" ? join(root, path) : resolve(dirname(join(root, path)), file)
    if (!existsSync(absolute)) return true
    return anchor !== undefined && statSync(absolute).isFile() &&
      !headings(readFileSync(absolute, "utf8")).map(slug).includes(anchor)
  })
}

export const linksOf = (path: string): ReadonlyArray<string> =>
  [...withoutFences(read(path)).matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]!)
