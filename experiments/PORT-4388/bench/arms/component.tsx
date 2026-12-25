/** Today, for a plugin compiled into the app only: the unmodified first-party Fleet view. */
import { Fleet } from "original/apps/mvp/plugins/fleet/src/components/Fleet.tsx"
import { createRoot } from "react-dom/client"
import type { Run } from "../rows.ts"

globalThis.arm = {
  mount: (into, live) => {
    // The tab's `Watched` value, a new object only when the rows are new, as `plugins/fleet/src/tab.ts` keeps it.
    let ready: { readonly _tag: "Ready"; readonly rows: ReadonlyArray<Run> } = { _tag: "Ready", rows: live.current() }
    const runs = {
      current: () => {
        if (ready.rows !== live.current()) ready = { _tag: "Ready", rows: live.current() }
        return ready
      },
      subscribe: live.subscribe
    }
    const none = { _tag: "Ready" as const, rows: [] }
    const machines = { current: () => none, subscribe: () => () => undefined }
    const tab = { queries: { runs: () => runs, machines: () => machines } }
    createRoot(into).render(<Fleet tab={tab as never} repository={{ owner: "acme", name: "widgets" }} />)
  }
}
