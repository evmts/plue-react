import { execFileSync } from "node:child_process"
import { isDeepStrictEqual } from "node:util"

const context = "Use the Smithers skill for durable workflows. Respect existing model and account pins."
const output = JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } })
const COMMAND = "echo '" + output + "'"
const OUR_GROUP = { hooks: [{ type: "command", command: COMMAND }] }

// Only exercise the constant command, never a command read from user configuration.
function verifyHook() {
  try {
    // The installed echo command never reads stdin. Writing to its pipe
    // can race a successful shell exit and turn verification into EPIPE.
    const actual = execFileSync("/bin/sh", ["-c", COMMAND], {
      encoding: "utf8",
      env: {},
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"]
    })
    if (actual.trim() === output) return { status: "verified", changes: [], detail: "SessionStart command passed" }
  } catch { /* Return a fixed diagnostic without subprocess output. */ }
  return { status: "failed", changes: [], detail: "SessionStart command failed" }
}

export function planHook(raw, mode) {
  let doc
  if (raw === null || raw === undefined) {
    doc = null
  } else {
    try { doc = JSON.parse(raw) }
    catch { return { status: "conflict", changes: [], detail: "Invalid JSON" } }
    if (typeof doc !== "object" || doc === null || Array.isArray(doc))
      return { status: "conflict", changes: [], detail: "Root is not a JSON object" }
  }

  const root = doc ?? {}
  const hooksObj = root.hooks
  if (hooksObj !== undefined && (typeof hooksObj !== "object" || hooksObj === null || Array.isArray(hooksObj)))
    return { status: "conflict", changes: [], detail: "hooks is not an object" }
  const hooks = hooksObj ?? {}
  const ss = hooks.SessionStart
  if (ss !== undefined && !Array.isArray(ss))
    return { status: "conflict", changes: [], detail: "SessionStart is not an array" }
  const list = ss ?? []

  for (const entry of list) {
    if (!entry || typeof entry !== "object" || !Array.isArray(entry.hooks))
      return { status: "conflict", changes: [], detail: "Unexpected hook group structure" }
  }

  const idx = list.findIndex((group) => isDeepStrictEqual(group, OUR_GROUP))
  const has = idx >= 0
  if (list.some((group, i) => i !== idx && group.hooks.some((h) => h?.command === COMMAND))) {
    return { status: "conflict", changes: [], detail: "Duplicate or edited SessionStart group preserved" }
  }
  if (mode === "verify") {
    return has ? verifyHook() : { status: "missing", changes: [], detail: "SessionStart hook missing" }
  }

  if (mode === "undo") {
    if (!has) return { status: "unchanged", changes: [], detail: "Not present" }
    const updated = [...list.slice(0, idx), ...list.slice(idx + 1)]
    const newHooks = { ...hooks }
    if (updated.length) newHooks.SessionStart = updated
    else delete newHooks.SessionStart
    const newRoot = { ...root }
    if (Object.keys(newHooks).length) newRoot.hooks = newHooks
    else delete newRoot.hooks
    return { status: "undone", changes: ["SessionStart:removed"], detail: "Owned group removed", next: JSON.stringify(newRoot, null, 2) + "\n" }
  }

  if (has) return { status: "unchanged", changes: [], detail: "Already present" }

  const newList = [...list, OUR_GROUP]
  const newRoot = { ...root, hooks: { ...hooks, SessionStart: newList } }
  const next = JSON.stringify(newRoot, null, 2) + "\n"

  if (mode === "preview")
    return { status: "previewed", changes: ["SessionStart:install", `command:${COMMAND}`], detail: "Would add owned group" }

  return { status: "applied", changes: ["SessionStart:installed", `command:${COMMAND}`], detail: "Added owned group", next }
}
