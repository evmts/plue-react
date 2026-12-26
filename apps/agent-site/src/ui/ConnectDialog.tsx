import { Button, Input } from "@smthrs/ui"
import { Fragment, useCallback, useId } from "react"
import { copy, DOCS_URL } from "../copy.ts"
import type { Page, Pairing } from "./page.ts"
import { Problem } from "./RunRegion.tsx"

/**
 * Pairs the page with a bridge on the visitor's machine.
 *
 * It is the browser's own modal dialog, not `@smthrs/ui`'s: that one locks the page's scroll with a style element it
 * writes at run time, which this site's `style-src 'self'` refuses. The browser also traps focus and closes on Escape.
 */
export const ConnectDialog = ({ page, pairing }: { readonly page: Page; readonly pairing: Pairing }) => {
  const id = useId()
  const { connecting, failure, linked, typed } = pairing
  const show = useCallback((dialog: HTMLDialogElement) => {
    dialog.showModal()
    dialog.querySelector("input")?.focus()
    return () => dialog.close()
  }, [])
  return (
    <dialog
      ref={show}
      aria-labelledby={`${id}-title`}
      onCancel={(event) => {
        event.preventDefault()
        page.close()
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault()
          page.connect()
        }}
      >
        <h2 id={`${id}-title`}>{copy.actions.connectOpen}</h2>
        {linked ? null : (
          <>
            <p>{copy.connect.start}</p>
            {/* Lines break between words only: a browser may also break after a hyphen, which would split `--dir`. */}
            <pre tabIndex={0}>
              {copy.connect.command.split(" ").map((word, index) => <Fragment key={index}>{index === 0 ? "" : " "}<span>{word}</span></Fragment>)}
            </pre>
            <p id={`${id}-hint`}>{copy.connect.code}</p>
          </>
        )}
        <div className="field">
          <label htmlFor={`${id}-code`}>{copy.pairing}</label>
          <Input
            id={`${id}-code`}
            aria-describedby={linked ? undefined : `${id}-hint`}
            aria-invalid={failure === "bridge_refused" || undefined}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            readOnly={connecting}
            value={typed}
            onChange={(event) => page.type(event.currentTarget.value)}
          />
        </div>
        {failure === null ? null : <Problem code={failure} />}
        <div className="actions">
          <Button type="submit" variant="solid" disabled={typed.trim() === ""} aria-disabled={connecting || undefined}>
            {copy.actions.connect}
          </Button>
          <Button variant="outline" onClick={page.close}>{copy.actions.close}</Button>
          <a href={`${DOCS_URL}/guides/connect-your-agent.md`}>{copy.actions.docs}</a>
          <p className="note" aria-live="polite">{connecting ? copy.connect.connecting : null}</p>
        </div>
      </form>
    </dialog>
  )
}
