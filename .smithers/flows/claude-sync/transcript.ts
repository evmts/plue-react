import { createHash } from "node:crypto"

export type Message = {
  id: string
  thread: string
  role: "user" | "assistant"
  text: string
  at: string
}

export const digest = (s: string) => createHash("sha256").update(s).digest("hex")
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const sensitive =
  /-----BEGIN [^-]*PRIVATE KEY-----|(?:bearer|basic)\s+\S{8,}|(?:password|passwd|secret|authorization|api[_-]?key|token|cookie)["']?\s*[:=]\s*\S|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza|eyJ)[a-z\d_.-]{12,}|:\/\/[^/\s]+:[^/\s]+@|<system-reminder>|<local-command-|<command-|<task-notification>/i

/** Only ordinary conversation text crosses the boundary. Never serialize raw events. */
export function parseEvent(line: string, session: string): Array<Message> | "withheld" | "invalid" {
  let event: unknown
  try {
    event = JSON.parse(line)
  } catch {
    return "invalid"
  }
  if (!record(event)) return "invalid"
  const role = event.type
  if (role !== "user" && role !== "assistant") return []
  if (event.isMeta || event.isSidechain || event.isCompactSummary || event.toolUseResult) return []
  if (
    !uuid.test(session) || event.sessionId !== session || typeof event.uuid !== "string" ||
    !uuid.test(event.uuid) || typeof event.timestamp !== "string" ||
    !Number.isFinite(Date.parse(event.timestamp)) || !record(event.message) ||
    event.message.role !== role
  ) return "invalid"
  if (typeof event.cwd === "string" && /eliza/i.test(event.cwd)) return "withheld"
  const content = event.message.content
  const raw = typeof content === "string" ? content : Array.isArray(content)
    ? content.flatMap((b: unknown) => record(b) && b.type === "text" && typeof b.text === "string" ? [b.text] : [])
      .join("\n")
    : undefined
  if (raw === undefined) return "invalid"
  if (!raw.trim()) return []
  if (sensitive.test(raw)) return "withheld"
  const text = raw.replace(/[a-z\d+_=-]{48,}/gi, "[redacted]")
  if (text.trim() === "[redacted]") return "withheld"
  const thread = digest("claude-code:" + session)
  const messages: Array<Message> = []
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 16000, text.length)
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--
    messages.push({
      id: digest(thread + ":" + event.uuid + ":" + messages.length),
      thread,
      role,
      text: text.slice(start, end),
      at: new Date(event.timestamp).toISOString()
    })
    start = end
  }
  return messages
}
