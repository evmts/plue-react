/**
 * The visible toasts: which agents show, in what order, under which key. Framework-free.
 *
 * Without `hold` it follows apps/mvp's feed: needs you, failed, working, done, newest first, three at
 * most, keyed by agent and version (decision 0009: a new question, failure or attempt is a new
 * version). `hold` keeps the same rows while the person's focus is in
 * the stack, because removing or re-keying a focused row drops focus to the page body.
 */
const STATE = { started: "working", progress: "working", resolved: "working", failed: "failed", needs_you: "needs_you", done: "done" }
const RANK = ["needs_you", "failed", "working", "done"]
export const MAX_TOASTS = 3
export const ACTIONS = Object.freeze({ needs_you: "Answer", failed: "Try again" })

/** `visible(notice, now)` is Smithers' own `workNoticeVisible`; passed in so this file needs no bundler. */
export function createBoard(visible) {
  const agents = new Map()
  let shown = []
  const open = (now) => [...agents.values()]
    .filter((row) => visible({ state: row.state, updatedAtMs: row.updatedAtMs, open: true, hidden: row.hidden }, now))
  return {
    apply(event, now) {
      const state = STATE[event.kind]
      const before = agents.get(event.agent)
      const changed = before === undefined || event.kind !== "progress"
      const raised = before === undefined || ["started", "failed", "needs_you"].includes(event.kind)
      agents.set(event.agent, {
        agent: event.agent,
        state,
        detail: event.text === "" ? event.agent : `${event.agent}: ${event.text}`,
        updatedAtMs: changed ? now : before.updatedAtMs,
        version: (before?.version ?? 0) + (raised ? 1 : 0),
        hidden: changed ? false : before.hidden,
      })
    },
    hide(agent) {
      const row = agents.get(agent)
      if (row !== undefined) agents.set(agent, { ...row, hidden: true })
      shown = shown.filter((entry) => entry.agent !== agent)
    },
    view(now, { hold = false, focusInside = false } = {}) {
      if (hold && focusInside && shown.length > 0) {
        // A button the person may be on stays, even once its question is answered elsewhere.
        shown = shown.map((entry) => ({ ...agents.get(entry.agent), key: entry.key, action: ACTIONS[agents.get(entry.agent).state] ?? entry.action }))
        return shown
      }
      shown = open(now)
        .sort((a, b) => RANK.indexOf(a.state) - RANK.indexOf(b.state) || b.updatedAtMs - a.updatedAtMs)
        .slice(0, MAX_TOASTS)
        .map((row) => ({ ...row, key: hold ? row.agent : `${row.agent}:${row.version}`, action: ACTIONS[row.state] }))
      return shown
    },
    /** How many failures and requests are open but have no toast, so a held or full stack can say so. */
    unseen: (now) => open(now).filter((row) => ACTIONS[row.state] !== undefined && !shown.some(({ agent }) => agent === row.agent)).length,
  }
}
