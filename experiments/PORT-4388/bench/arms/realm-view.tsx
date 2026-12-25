import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@smthrs/ui"
import type { ViewProps } from "smithers:view"

type State = { readonly search: string; readonly hang: boolean }

const order: Record<string, number> = { stalled: 0, queued: 1, stopping: 2, working: 3 }
const words: Record<string, string> = {
  stalled: "Stalled",
  queued: "Waiting",
  stopping: "Stopping",
  working: "Working",
  failed: "Failed",
  stopped: "Stopped",
  done: "Done",
  retried: "Retried"
}
const columns = ["Run", "Agent", "Runner", "Account", "Usage", "State"]

const tokens = (count: number) =>
  count >= 1000000 ? (count / 1000000).toFixed(1) + "M" : count >= 1000 ? Math.round(count / 1000) + "k" : String(count)
const usage = (run: any) => {
  const parts = []
  if (run.contextTokens !== null) parts.push(tokens(run.contextTokens) + " tok")
  if (run.costUsd !== null) parts.push("$" + run.costUsd.toFixed(2))
  return parts.length === 0 ? "unreported" : parts.join(" · ")
}
const label = (run: any) => (run.number === null ? run.agent : ("T" + run.number + " " + (run.title ?? "")).trim())

export default function View({ props, state }: ViewProps<State>) {
  if (state.hang) for (;;) {}
  const runs = (props.runs as ReadonlyArray<any>)
    .filter((run) => state.search === "" || label(run).toLowerCase().includes(state.search))
    .sort(
      (a, b) =>
        (order[a.state] ?? 4) - (order[b.state] ?? 4) ||
        (a.queuedAt < b.queuedAt ? 1 : a.queuedAt > b.queuedAt ? -1 : 0)
    )
  return (
    <Table aria-label="Agent runs">
      <TableHeader>
        <TableRow>
          {columns.map((name) => (
            <TableHead key={name}>{name}</TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.slice(0, 40).map((run) => (
          <TableRow key={run.key}>
            <TableCell>{label(run)}</TableCell>
            <TableCell>{run.agent}</TableCell>
            <TableCell>{run.runner ?? "-"}</TableCell>
            <TableCell>{run.accountLabel ?? "-"}</TableCell>
            <TableCell>{usage(run)}</TableCell>
            <TableCell>{words[run.state] + (run.reason === null ? "" : " · " + run.reason)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
