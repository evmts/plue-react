/**
 * The plugin author's side of the frame: the same table in React, written with
 * care. Dates are parsed once, rows are drawn in a window, and work that does
 * not change is memoized.
 */
import { useMemo, useState, useSyncExternalStore } from "react"
import { createRoot } from "react-dom/client"
import type { Run } from "../rows.ts"
import { type Shown, shownOf } from "./frame-model.ts"

const height = 36
let rows = new Map<string, Shown>()
let list: ReadonlyArray<Shown> = []
let search = ""
let now = 0
let version = 0
const listeners = new Set<() => void>()
const changed = (): void => {
  version += 1
  for (const listener of listeners) listener()
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

const columns = ["Run", "Agent", "Runner", "Account", "Time", "Last event", "Usage", "State"]

function App() {
  const at = useSyncExternalStore(subscribe, () => version)
  const [top, setTop] = useState(0)
  const sorted = useMemo(
    () => list.filter((row) => row.text.includes(search)).sort((a, b) => a.order - b.order || b.queued - a.queued),
    [at]
  )
  const first = Math.max(0, Math.floor(top / height) - 6)
  const shown = sorted.slice(first, first + Math.ceil(innerHeight / height) + 12)
  return (
    <div style={{ height: "100vh", overflow: "auto" }} onScroll={(event) => setTop(event.currentTarget.scrollTop)}>
      <table aria-label="Agent runs" aria-rowcount={sorted.length + 1} style={{ width: "100%" }}>
        <thead>
          <tr style={{ height }}>
            {columns.map((column) => (
              <th key={column}>{column}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr style={{ height: first * height }} aria-hidden="true" />
          {shown.map((row, index) => (
            <tr key={row.key} style={{ height }} aria-rowindex={first + index + 2}>
              {row.cells(now).map((cell, position) => (
                <td key={position}>{cell}</td>
              ))}
            </tr>
          ))}
          <tr style={{ height: Math.max(0, sorted.length - first - shown.length) * height }} aria-hidden="true" />
        </tbody>
      </table>
    </div>
  )
}

addEventListener(
  "message",
  (event) => {
    const [port] = event.ports
    if (port === undefined) return
    now = event.data.now
    rows = new Map((event.data.rows as ReadonlyArray<Run>).map((run) => [run.key, shownOf(run)]))
    list = [...rows.values()]
    port.onmessage = ({ data }) => {
      if (data.hang === true) for (;;);
      if (data.search !== undefined) search = data.search.toLowerCase()
      for (const run of data.changed ?? []) rows.set(run.key, shownOf(run))
      for (const key of data.gone ?? []) rows.delete(key)
      if (data.changed !== undefined) list = [...rows.values()]
      changed()
    }
    createRoot(document.getElementById("app")!).render(<App />)
  },
  { once: true }
)
