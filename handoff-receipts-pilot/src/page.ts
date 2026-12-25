/** Builds the offline test page: one HTML file, no network, no names collected. */
import type { Entry } from "./receipts.ts"
import { receipts, render } from "./receipts.ts"
import { log } from "./log.ts"
import type { Spec } from "../fixtures/specs.ts"
import { options, schedule, volunteers } from "./trial.ts"

const ordinal = ["first", "second", "third"] as const

export const page = (specs: ReadonlyArray<Spec>, traces: Readonly<Record<string, ReadonlyArray<Entry>>>): string => {
  const items = Object.fromEntries(specs.map((spec) => [spec.id, {
    turn: ordinal[spec.target - 1],
    options: options(spec),
    log: log(traces[spec.id]!),
    receipts: render(receipts(traces[spec.id]!))
  }]))
  // The answer key is not in the page.
  const data = JSON.stringify({ items, schedule: schedule(specs.map((spec) => spec.id)) }).replaceAll("<", "\\u003c")
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
<title>Session reading test</title>
<style>
body { font: 16px/1.5 system-ui, sans-serif; max-width: 70rem; margin: 2rem auto; padding: 0 1rem }
pre { font: 14px/1.5 ui-monospace, monospace; border: 1px solid; padding: 1rem; overflow-x: auto }
fieldset { margin: 1rem 0 } label { display: block } button { font: inherit; padding: .4rem 1rem }
</style>
<main id="main">
<h1>Session reading test</h1>
<p>You will read 12 short records of three agents working in turn. Answer three questions about each. Work at your normal pace.</p>
<p>In a log, an agent takes control on its “decision=created parent=…” line. In a receipt, the heading says so.</p>
<p>A file counts as saved only if the record confirms it: “saved” in a receipt, or a “copy-back-settled” line with the same bundle in a log.</p>
<label>Volunteer number <select id="volunteer">${volunteers.map((n) => `<option>${n}</option>`).join("")}</select></label>
<p><button id="start">Start</button></p>
</main>
<script type="application/json" id="data">${data}</script>
<script>
const { items, schedule } = JSON.parse(document.getElementById("data").textContent)
const main = document.getElementById("main")
const results = []
const el = (tag, text) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; return node }
document.getElementById("start").onclick = () => {
  const volunteer = Number(document.getElementById("volunteer").value)
  const trials = schedule.filter((trial) => trial.volunteer === volunteer)
  const show = (index) => {
    main.replaceChildren()
    if (index === trials.length) return finish(volunteer)
    const trial = trials[index], item = items[trial.trace]
    main.append(el("h1", (index + 1) + " of " + trials.length))
    const form = el("form")
    const questions = {
      who: "Which agent took control " + item.turn + "?",
      where: "Which folder did that agent work in?",
      saved: "Which files from that agent are confirmed saved?"
    }
    for (const [field, question] of Object.entries(questions)) {
      const set = el("fieldset"); set.append(el("legend", question))
      for (const option of item.options[field]) {
        const label = el("label"), input = el("input")
        input.type = "radio"; input.name = field; input.value = option; input.required = true
        label.append(input, " " + option); set.append(label)
      }
      form.append(set)
    }
    form.append(el("button", "Next"))
    main.append(el("pre", item[trial.arm]), form)
    scrollTo(0, 0)
    const start = performance.now()
    form.onsubmit = (event) => {
      event.preventDefault()
      const ms = Math.round(performance.now() - start)
      results.push({ ...trial, answer: Object.fromEntries(new FormData(form)), ms })
      show(index + 1)
    }
  }
  show(0)
}
const finish = (volunteer) => {
  const output = JSON.stringify(results, null, 1)
  main.append(el("h1", "Done"), el("p", "Save this file and give it to the person running the test."))
  const link = el("a", "Save answers")
  link.href = URL.createObjectURL(new Blob([output], { type: "application/json" }))
  link.download = "volunteer-" + volunteer + ".json"
  main.append(link)
}
</script>
</html>
`
}
