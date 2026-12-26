import { Alert } from "@smthrs/ui"
import { useLayoutEffect, useRef } from "react"
import type { FailureCode } from "../contract.ts"
import { copy } from "../copy.ts"
import type { Entry, RunState } from "./run.ts"
import { split } from "./text.ts"

/** Says what went wrong, once, as soon as it is on the page. */
export const Problem = ({ code }: { readonly code: FailureCode }) => (
  <Alert variant="destructive" data-code={code}>{copy.failures[code]}</Alert>
)

/** How close to its end the log still counts as being read at the end. */
const NEAR_END = 24

/**
 * The run: whose it is, how it stands, and what it produced. Only the status speaks as a run goes on. The log keeps
 * quiet, because reading out every piece of streamed text would drown everything else.
 */
export const RunRegion = ({ agent, demoPrompt, run }: {
  readonly run: RunState
  /** The chosen example's prompt, shown until a run has one of its own. */
  readonly demoPrompt: string | null
  readonly agent: { readonly name: string } | null
}) => {
  const log = useRef<HTMLDivElement>(null)
  const atEnd = useRef(true)
  useLayoutEffect(() => {
    if (run.entries.length === 0) atEnd.current = true
    if (log.current !== null && atEnd.current) log.current.scrollTop = log.current.scrollHeight
  }, [run.entries])

  const ofDemo = run.status === "idle" ? agent === null : run.source === "demo"
  const prompt = run.prompt ?? demoPrompt
  return (
    <section className="run" aria-label={copy.run.label} data-state={run.status}>
      <header>
        <p className="source" dir="auto">
          {ofDemo ? copy.demo.label : agent === null ? copy.local.label : `${copy.local.label} · ${agent.name}`}
        </p>
        <p className="status" role="status">{copy.states[run.status]}</p>
      </header>
      <div
        ref={log}
        className="log"
        role="log"
        aria-label={copy.run.log}
        aria-live="off"
        tabIndex={0}
        onScroll={({ currentTarget: { clientHeight, scrollHeight, scrollTop } }) => {
          atEnd.current = scrollHeight - scrollTop - clientHeight < NEAR_END
        }}
      >
        {prompt === null ? null : <blockquote dir="auto">{prompt}</blockquote>}
        {run.entries.map((entry, index) => <Row key={index} entry={entry} running={run.status === "running"} />)}
      </div>
      {run.failure === null ? null : <Problem code={run.failure} />}
    </section>
  )
}

/** One thing the run produced, always as plain text: an agent's words are never markup or a link here. */
const Row = ({ entry, running }: { readonly entry: Entry; readonly running: boolean }) => {
  if (entry.kind === "output") return <pre className="output" dir="auto">{entry.text}</pre>
  if (entry.kind === "text") {
    return split(entry.text).map(({ code, text }, index) =>
      code ? <pre key={index}><code>{text}</code></pre> : <p key={index} dir="auto">{text}</p>
    )
  }
  const { input, name, result } = entry
  const state = result === null ? (running ? copy.states.running : "") : result.ok ? copy.run.ok : copy.run.failed
  return (
    <details data-ok={result?.ok}>
      <summary>
        <code className="name">{name}</code>
        <code className="input">{input}</code>
        <span>{state}</span>
      </summary>
      <pre dir="auto">{input}</pre>
      {result === null || result.output === "" ? null : <pre dir="auto">{result.output}</pre>}
    </details>
  )
}
