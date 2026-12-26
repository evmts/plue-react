/** The page the automated measurement drives. `replay.html?mode=grouped&trace=busy&form=A` */
import { play, startWorkspace, type Mode } from "./Workspace"
import { installProbe } from "./probe.mjs"
import { makeTrace, TRACE_MS } from "./traces.mjs"

const query = new URLSearchParams(location.search)
const events = makeTrace(query.get("trace") ?? "busy", query.get("form") ?? "A")
const workspace = startWorkspace(document.getElementById("root")!, (query.get("mode") ?? "grouped") as Mode)
// The person starts in the message box. This is the page's one scripted focus, before the probe watches.
document.querySelector("textarea")!.focus()
const began = performance.now()
const log = installProbe(() => performance.now() - began)
const applied: Array<{ id: string; at: number }> = []
const result = { log, applied, finished: false }
Object.assign(window, { replay: result })
void play(events, TRACE_MS, (event) => {
  applied.push({ id: event.id, at: performance.now() - began })
  workspace.apply(event)
}).then(() => { result.finished = true })
