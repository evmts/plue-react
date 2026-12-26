import { Button, SegmentedControl, Textarea, Wordmark } from "@smthrs/ui"
import { useId, useLayoutEffect, useRef, useSyncExternalStore } from "react"
import { copy, DOCS_URL } from "../copy.ts"
import { ConnectDialog } from "./ConnectDialog.tsx"
import type { Page } from "./page.ts"
import { Problem, RunRegion } from "./RunRegion.tsx"

/** The whole page: a view over {@link Page}, which holds every decision. */
export const App = ({ page }: { readonly page: Page }) => {
  const state = useSyncExternalStore(page.subscribe, page.state)
  const { agent, example, lost, message, pairing, run } = state
  const running = run.status === "running"
  const local = agent !== null
  const messageId = useId()
  const messageBox = useRef<HTMLTextAreaElement>(null)
  const connectButton = useRef<HTMLButtonElement>(null)

  // Closing the dialog puts the visitor where they go next: the new message box, or the button that opened the dialog.
  // So does losing the message box they were in, which leaves focus nowhere.
  const open = pairing !== null
  const before = useRef({ open, local })
  useLayoutEffect(() => {
    const closed = before.current.open && !open
    const dropped = before.current.local && !local && document.activeElement === document.body
    if (closed || dropped) (messageBox.current ?? connectButton.current)?.focus()
    before.current = { open, local }
  }, [open, local])

  return (
    <main>
      <header>
        <Wordmark className="mark" />
        <a className="docs" href={DOCS_URL}>{copy.actions.docs}</a>
        <h1>{copy.title}</h1>
        <p className="lead">{copy.lead}</p>
      </header>

      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault()
          page.run()
        }}
      >
        {local
          ? (
            <div className="message">
              <label htmlFor={messageId}>{copy.local.message}</label>
              <Textarea
                id={messageId}
                ref={messageBox}
                rows={3}
                value={message}
                onChange={(event) => page.write(event.currentTarget.value)}
              />
            </div>
          )
          : (
            <SegmentedControl
              aria-label={copy.demo.example}
              value={example.id}
              options={page.examples.map(({ id, title }) => ({ value: id, label: title, disabled: running }))}
              onValueChange={page.select}
            />
          )}
        <div className="actions">
          <RunButton page={page} running={running} again={run.status !== "idle" && (run.source === "local") === local} blank={local && message.trim() === ""} />
          <Button
            ref={connectButton}
            variant="outline"
            aria-haspopup={local ? undefined : "dialog"}
            onClick={() => local ? page.disconnect() : page.open()}
          >
            {local ? copy.actions.disconnect : copy.actions.connectOpen}
          </Button>
          <p className="note">{local ? copy.local.note : copy.demo.note}</p>
        </div>
        {lost && run.failure !== "bridge_lost" ? <Problem code="bridge_lost" /> : null}
      </form>

      <RunRegion run={run} demoPrompt={local ? null : example.prompt} agent={agent} />
      {pairing === null ? null : <ConnectDialog page={page} pairing={pairing} />}
    </main>
  )
}

/**
 * Run, Stop and Run again are one button, so keyboard focus stays put as a run starts and ends. A double click or a
 * held key presses it once: the second press would otherwise land on Stop.
 */
const RunButton = ({ again, blank, page, running }: {
  readonly page: Page
  readonly running: boolean
  readonly again: boolean
  readonly blank: boolean
}) => (
  <Button
    className="run-button"
    variant={running ? "outline" : "solid"}
    disabled={!running && blank}
    onKeyDown={(event) => {
      if (event.repeat) event.preventDefault()
    }}
    onClick={(event) => {
      if (event.detail > 1) return
      if (running) page.stop()
      else page.run()
    }}
  >
    {running ? copy.actions.stop : again ? copy.actions.again : copy.actions.run}
  </Button>
)
