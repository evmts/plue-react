/** A message box, Smithers' real toast stack, and one of the announcement policies. */
import { useState } from "react"
import { flushSync } from "react-dom"
import { createRoot } from "react-dom/client"
import { Toast, ToastStack } from "@smithers/agent-status/ToastStack"
import { workNoticeVisible } from "@smithers/agent-status/notices"
import { POLICIES } from "./announcer.mjs"
import { createBoard } from "./board.mjs"

type Event = { id: string; t: number; agent: string; kind: string; text: string }
type Told = { level: "polite" | "assertive"; text: string; ids: string[] }
/**
 * `basic`: one status region says every event. `grouped`: the policy under test, which also
 * holds toasts still while focus is in them. `smithers`: the stack as it ships, its own live
 * region and nothing else. `steal`: a deliberately broken control that focuses each request.
 */
export type Mode = "basic" | "grouped" | "smithers" | "steal"

const KEEP_MS = 60_000

export function startWorkspace(host: HTMLElement, mode: Mode, prompt = "Message") {
  const board = createBoard(workNoticeVisible)
  const policy = mode === "smithers" ? undefined : POLICIES[mode === "steal" ? "basic" : mode]()
  const grouped = mode === "grouped"
  const root = createRoot(host)
  const began = performance.now()
  const now = () => performance.now() - began
  let told: Array<Told & { key: number; at: number }> = []
  let count = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  const stack = () => host.querySelector<HTMLElement>('[data-slot="toast-stack"]')
  const draw = () => {
    const inside = stack()?.contains(document.activeElement) === true
    const rows = board.view(now(), { hold: grouped, focusInside: inside })
    told = told.filter((entry) => now() - entry.at < KEEP_MS)
    flushSync(() => root.render(<View rows={rows} unseen={grouped ? board.unseen(now()) : 0} />))
  }
  const say = (list: Told[]) => {
    for (const entry of list) told.push({ ...entry, key: count++, at: now() })
  }
  const arm = () => {
    clearTimeout(timer)
    const due = policy?.dueAt()
    if (due !== undefined) {
      timer = setTimeout(() => {
        say(policy.flush(now()))
        draw()
        arm()
      }, Math.max(0, Math.ceil(due - now())))
    }
  }
  const hide = (agent: string) => {
    board.hide(agent)
    draw()
    const next = stack()?.querySelector<HTMLElement>("[data-toast-focus]") ?? host.querySelector<HTMLElement>("textarea")
    next?.focus()
  }

  function Composer() {
    const [text, setText] = useState("")
    return (
      <label>
        {prompt}
        <textarea data-probe="composer" rows={6} value={text} onChange={(event) => setText(event.target.value)} />
      </label>
    )
  }

  function View({ rows, unseen }: { rows: ReturnType<typeof board.view>; unseen: number }) {
    return (
      <>
        <Composer />
        <ToastStack label="Agent activity" {...(mode === "smithers" ? {} : { "aria-live": "off" as const })}>
          {rows.map((row: { key: string; agent: string; state: "working"; detail: string; action?: string }) => (
            <Toast
              key={row.key}
              tone={row.state}
              detail={row.detail}
              data-subject={row.agent}
              onOpen={() => {}}
              onHide={() => hide(row.agent)}
              {...(row.action === undefined ? {} : { action: { label: row.action, onAction: () => {} } })}
            />
          ))}
        </ToastStack>
        {unseen === 0 ? null : <p data-probe="unseen">{unseen} more need you</p>}
        {grouped ? (
          // Both regions are here, empty, before anything is said, and each message is a new node:
          // the same words twice are still two announcements, and neither replaces the other.
          (["assertive", "polite"] as const).map((level) => (
            <div key={level} className="sui-sr-only" aria-live={level} aria-relevant="additions" aria-atomic="false">
              {told.filter((entry) => entry.level === level).map((entry) => <p key={entry.key}>{entry.text}</p>)}
            </div>
          ))
        ) : mode === "smithers" ? null : (
          <div className="sui-sr-only" role="status">{told.at(-1)?.text ?? ""}</div>
        )}
      </>
    )
  }

  draw()
  const tick = setInterval(draw, 1000)
  return {
    apply(event: Event) {
      board.apply(event, now())
      if (policy !== undefined) say(policy.push(event, now()))
      draw()
      if (mode === "steal" && event.kind === "needs_you") stack()?.querySelector<HTMLElement>("[data-toast-focus]")?.focus()
      arm()
    },
    stop() {
      clearInterval(tick)
      clearTimeout(timer)
      root.unmount()
    },
  }
}

/** Plays a trace in real time (or `speed` times faster). Resolves when `endMs` of trace time has passed. */
export function play(events: Event[], endMs: number, apply: (event: Event) => void, speed = 1): Promise<void> {
  const began = performance.now()
  return new Promise((done) => {
    let at = 0
    const next = () => {
      while (at < events.length && events[at]!.t / speed <= performance.now() - began) apply(events[at++]!)
      const wait = (at < events.length ? events[at]!.t : endMs) / speed - (performance.now() - began)
      if (at === events.length && wait <= 0) done()
      else setTimeout(next, Math.max(0, wait))
    }
    next()
  })
}
