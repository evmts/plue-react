/**
 * The three interventions. Each works only from the patch, the files on disk
 * and the real tool error; none can see which case it is looking at.
 */
import { apply, Engine, type Files, Match } from "./tool.ts"

export const arms = ["no_change", "skill_lesson", "tool_error", "preflight"] as const
export type Arm = (typeof arms)[number]

/** Arm 2: text added to the agent's instructions. Nothing enforces it. */
export const lesson = `Before calling apply_patch:
- Read each file again just before you patch it, and copy its lines exactly, indentation included.
- Give one "*** Update File" section per path, with its chunks in top-to-bottom order.
- "@@" takes a literal line of the file, never line numbers. Start every other line with " ", "+" or "-".
- If the lines you anchor on occur more than once, add an "@@" line that singles out the place.
- A chunk that only adds lines needs an "@@" line, unless you mean the end of the file.
- "*** Add File" replaces an existing file. Use it on one only to rewrite the whole file.`

const show = (content: string, from: number, to: number): string => {
  const lines = content.split("\n")
  const start = Math.max(0, from)
  return `lines ${start + 1}-${Math.min(lines.length, to)} hold:\n${lines.slice(start, to).join("\n")}`
}

/** Upstream `nearest` tries only the first non-blank line alone; fall back to the others, longest first. */
export const nearestRegion = (content: string, wanted: ReadonlyArray<string>): string | undefined => {
  const lines = [...wanted].filter((line) => line.trim().length > 3).sort((a, b) => b.length - a.length)
  for (const needle of [wanted.join("\n"), ...lines]) {
    const found = Match.nearest(content, needle)
    if (found) return `lines ${found.startLine}-${found.endLine} hold:\n${found.text}`
  }
  return undefined
}

/** Arm 3: the same refusals as today, with the facts a repair needs appended. Never adds a refusal. */
export const clarify = (files: Files, patch: string, message: string): string => {
  const failed = /^Failed to find (?:expected lines|context '[\s\S]*') in /.test(message)
  if (!failed) return message
  for (const hunk of Engine.parsePatch(patch).hunks) {
    const content = files[hunk.path]
    if (hunk.kind !== "update" || content === undefined) continue
    const lines = content.split("\n")
    for (const chunk of hunk.chunks) {
      const at = Engine.seekSequence(lines, chunk.oldLines, 0, false)
      if (message === `Failed to find context '${chunk.changeContext}' in ${hunk.path}`) {
        if (/^-\d+(,\d+)? \+\d+/.test(chunk.changeContext)) {
          return `${message}\n"@@" takes a literal line of the file, not line numbers.`
        }
        const near = at !== undefined && chunk.oldLines.length > 0
          ? show(content, at - 3, at + chunk.oldLines.length + 3)
          : nearestRegion(content, [chunk.changeContext])
        return near ? `${message}\nIn ${hunk.path}, ${near}` : `${message}\nNo such line is in the file.`
      }
      if (message === `Failed to find expected lines in ${hunk.path}:\n${chunk.oldLines.join("\n")}`) {
        if (at !== undefined) {
          return `${message}\nThose lines are at line ${at + 1}, above an earlier chunk. Order chunks top to bottom.`
        }
        const near = nearestRegion(content, chunk.oldLines)
        return near ? `${message}\nIn ${hunk.path}, ${near}` : `${message}\nNo line of it is in the file.`
      }
    }
  }
  return message
}

const positions = (lines: ReadonlyArray<string>, pattern: ReadonlyArray<string>, start: number): Array<number> => {
  const out: Array<number> = []
  for (let i = start; i + pattern.length <= lines.length; i++) {
    if (pattern.every((line, p) => lines[i + p]!.trim() === line.trim())) out.push(i)
  }
  return out
}

/**
 * Arm 4: a dry run before the call. It repeats the tool's own error text
 * unimproved, so arms 3 and 4 differ in what they do, and it also stops three
 * patches the tool accepts. Sending the same patch again overrides it.
 */
export const preflight = async (files: Files, patch: string): Promise<string | undefined> => {
  const dry = await apply(files, patch)
  if (!dry.ok) return dry.message
  const again = "If that is intended, send the same patch again."
  for (const hunk of Engine.parsePatch(patch).hunks) {
    const content = files[hunk.path]
    if (content === undefined) continue
    if (hunk.kind === "add") {
      return `${hunk.path} already exists and this patch replaces all of it; ${show(content, 0, 20)}\n${again}`
    }
    if (hunk.kind !== "update") continue
    const lines = content.split("\n")
    let cursor = 0
    for (const chunk of hunk.chunks) {
      if (chunk.changeContext !== undefined) {
        const places = positions(lines, [chunk.changeContext], cursor)
        if (chunk.oldLines.length === 0 && places.length > 1) {
          return `"@@ ${chunk.changeContext}" matches lines ${
            places.map((n) => n + 1).join(", ")
          } of ${hunk.path}; the first is used.\n${again}`
        }
        cursor = Engine.seekSequence(lines, [chunk.changeContext], cursor, false) + 1
      }
      if (chunk.oldLines.length === 0) {
        if (chunk.changeContext === undefined && content !== "") {
          return `This chunk has no "@@" line, so its text goes at the end of ${hunk.path}.\n${again}`
        }
        continue
      }
      const at = Engine.seekSequence(lines, chunk.oldLines, cursor, chunk.isEndOfFile)
      if (at === undefined) continue
      const indent = (line: string) => /^\s*/.exec(line)![0]
      if (chunk.oldLines.some((line: string, i: number) => line.trim() !== "" && indent(line) !== indent(lines[at + i]!))) {
        return `The expected lines match ${hunk.path} only when indentation is ignored; ${
          show(content, at - 2, at + chunk.oldLines.length + 2)
        }\n${again}`
      }
      const places = positions(lines, chunk.oldLines, cursor)
      if (chunk.changeContext === undefined && !chunk.isEndOfFile && places.length > 1) {
        return `The expected lines match lines ${
          places.map((n) => n + 1).join(", ")
        } of ${hunk.path}; the first is used.\n${again}`
      }
      cursor = at + chunk.oldLines.length
    }
  }
  return undefined
}
