/**
 * One person's session: six five-minute parts, each followed by five questions. Runs offline
 * from a file and sends nothing; the person saves their answers as a JSON file at the end.
 * The page never says which policy is playing.
 */
import { useState, type FormEvent } from "react"
import { createRoot } from "react-dom/client"
import { play, startWorkspace } from "./Workspace"
import { installProbe } from "./probe.mjs"
import { quizFor } from "./quiz.mjs"
import { PARTICIPANTS, planFor, SCHEMA } from "./study.mjs"
import { makeTrace, TRACE_MS } from "./traces.mjs"

/** `?speed=60` is for checking the page. Its files say so, and the scorer refuses them. */
const speed = Number(new URLSearchParams(location.search).get("speed") ?? 1)
type Part = { policy: "basic" | "grouped"; trace: string; form: string; answers: Record<string, string>; focus: unknown[]; announcements: unknown[] }
type Question = { id: string; ask: string; options: string[] }

const began = performance.now()
const log = installProbe(() => Math.round(performance.now() - began))

let stop: (() => void) | undefined

function Session() {
  const [step, setStep] = useState<"setup" | "ready" | "playing" | "ended" | "questions" | "finished">("setup")
  const [who, setWho] = useState({ participant: "", screenReader: "", browser: navigator.userAgent })
  const [parts, setParts] = useState<Part[]>([])
  const [heard, setHeard] = useState<Pick<Part, "focus" | "announcements">>({ focus: [], announcements: [] })
  const plan = who.participant === "" ? [] : planFor(who.participant)
  const now = plan[parts.length]
  // Each heading takes focus because the person pressed the button that brought it.
  const heading = (words: string) => <h1 key={words} tabIndex={-1} ref={(element) => element?.focus()}>{words}</h1>

  const start = () => {
    setStep("playing")
    const host = document.getElementById("workspace")!
    const workspace = startWorkspace(host, now.policy, "Type anything here while you listen")
    host.querySelector("textarea")!.focus()
    // The person's own press caused that focus, so this part's log starts after it.
    const from = { focus: log.focus.length, announcements: log.announcements.length }
    void play(makeTrace(now.trace, now.form), TRACE_MS, workspace.apply, speed).then(() => {
      setHeard({ focus: log.focus.slice(from.focus), announcements: log.announcements.slice(from.announcements) })
      stop = workspace.stop
      setStep("ended")
    })
  }
  const answer = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const answers = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>
    const next = [...parts, { ...now, answers, ...heard }]
    setParts(next)
    setStep(next.length === plan.length ? "finished" : "ready")
  }
  const save = () => {
    const file = { schema: SCHEMA, ...who, automated: navigator.webdriver, speed, parts }
    const link = document.createElement("a")
    link.href = URL.createObjectURL(new Blob([JSON.stringify(file, null, 1)], { type: "application/json" }))
    link.download = `session-${who.participant}.json`
    link.click()
  }

  if (step === "setup") {
    return (
      <form onSubmit={(event) => {
        event.preventDefault()
        const form = new FormData(event.currentTarget)
        setWho({ ...who, participant: String(form.get("participant")), screenReader: String(form.get("screenReader")) })
        setStep("ready")
      }}>
        <h1>Agent activity session</h1>
        <p>Six parts of five minutes. Type in the box and listen. After each part, answer five questions from memory. Don't enter your name.</p>
        <p><label>Participant <select name="participant" required>{PARTICIPANTS.map((id: string) => <option key={id}>{id}</option>)}</select></label></p>
        <p><label>Screen reader and version <input name="screenReader" required autoComplete="off" /></label></p>
        <button>Continue</button>
      </form>
    )
  }
  if (step === "finished") {
    return <>{heading("All six parts are done")}<button onClick={save}>Save answers</button></>
  }
  if (step === "questions") {
    return (
      <form onSubmit={answer}>
        {heading(`Questions for part ${parts.length + 1}`)}
        {quizFor(now.trace, now.form).map(({ id, ask, options }: Question) => (
          <fieldset key={id}>
            <legend>{ask}</legend>
            {options.map((option) => <p key={option}><label><input type="radio" name={id} value={option} required /> {option}</label></p>)}
          </fieldset>
        ))}
        <button>Submit answers</button>
      </form>
    )
  }
  return (
    <>
      {step === "ready" ? heading(`Part ${parts.length + 1} of ${plan.length}`) : <h1>{`Part ${parts.length + 1} of ${plan.length}`}</h1>}
      {step === "ready" ? <button onClick={start}>Start</button> : null}
      {/* The part ends without moving focus: the person goes on when they choose to. */}
      <p role="status">{step === "ended" ? "This part is over. Press Go to questions." : ""}</p>
      {step === "ended" ? <button onClick={() => { stop?.(); stop = undefined; setStep("questions") }}>Go to questions</button> : null}
    </>
  )
}
const root = document.getElementById("root")!
root.insertAdjacentHTML("afterend", '<div id="workspace"></div>')
createRoot(root).render(<Session />)
