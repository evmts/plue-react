/**
 * The best improvement on today's stack for arbitrary code: decision 0017's
 * `app` renderer, a React app in a sandboxed frame over one transferred port.
 * It is designed but not built upstream, so this is its cheapest form: the app
 * comes prebuilt (no import map, no TSX compiled in the frame, no second
 * wrapper frame) and the host sends only what changed.
 */
import type { Run } from "../rows.ts"

/** `run.ts` puts the built app here. */
declare global {
  var frameApp: string
}

let port: MessagePort | undefined

globalThis.arm = {
  mount: (into, live, now) => {
    const frame = document.createElement("iframe")
    frame.setAttribute("sandbox", "allow-scripts")
    frame.title = "Fleet"
    frame.style.cssText = "border:0;width:100%;height:100%"
    const channel = new MessageChannel()
    port = channel.port1
    let sent = live.current()
    frame.addEventListener("load", () => {
      frame.contentWindow!.postMessage({ rows: sent, now }, "*", [channel.port2])
    })
    live.subscribe(() => {
      const rows = live.current()
      const before = new Set(sent)
      const kept = new Set(rows)
      const changed = rows.filter((row) => !before.has(row))
      const keys = new Set(changed.map(({ key }) => key))
      const gone = sent.filter((row: Run) => !kept.has(row) && !keys.has(row.key)).map(({ key }) => key)
      sent = rows
      channel.port1.postMessage({ changed, gone })
    })
    frame.srcdoc =
      `<!doctype html><html lang="en"><body style="margin:0;height:100vh"><div id="app"></div>` +
      `<script>${frameApp.replaceAll("</script", "<\\/script")}</script></body></html>`
    into.append(frame)
  },
  search: (text) => port!.postMessage({ search: text }),
  hang: () => port!.postMessage({ hang: true })
}
