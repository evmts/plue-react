// An isolated browser page. Agent settings stay on the signed-in site. Flows
// can request a plan, but only the person can start it and share the result.
interface Profile { id: string; name: string; instructions: string; style: "concise" | "detailed" }
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const input = (id: string) => element<HTMLInputElement>(id)
const profiles = element<HTMLSelectElement>("profiles")
const status = element("status")
const task = element<HTMLTextAreaElement>("task")
const answer = element("answer")
const setup = element<HTMLFormElement>("setup")
const connect = element<HTMLButtonElement>("connect")
const run = element<HTMLButtonElement>("run")
const send = element<HTMLButtonElement>("send")
const initial: Profile = { id: "default", name: "Assistant", instructions: "", style: "concise" }
let saved: Profile[] = []
let user = ""
let current = ""
let pending = false
const opener = window.opener as Window | null
const caller = location.hash.slice(1)
const flowOrigin = opener && ["https://patterns.smithers.sh", "https://flows.smithers.sh"].includes(caller) ? caller : ""
const session = async () => {
  const response = await fetch("/api/session", { cache: "no-store" })
  if (!response.ok) throw new Error("Could not check your account. Reload this page to try again.")
  return response.json() as Promise<{ user?: { id: string; login: string } }>
}
const lock = () => {
  input("api-key").value = ""
  setup.hidden = element("workspace").hidden = true
  run.disabled = true
}
const check = async () => {
  if ((await session()).user?.id !== user) {
    lock()
    throw new Error("Your account changed. Reload this page.")
  }
}
const error = (e: unknown) => { status.textContent = e instanceof Error ? e.message : "Please try again." }
const key = () => "smithers.agents.v1:" + user
function select(id: string) {
  const value = saved.find(item => item.id === id) ?? (id === "new" ? { ...initial, name: "" } : initial)
  input("name").value = value.name
  input("instructions").value = value.instructions
  input("style").value = value.style
  element("remove").hidden = id === "new" || !saved.some(item => item.id === id)
  if (id === "new") element<HTMLDetailsElement>("settings").open = true
  send.hidden = answer.hidden = true
  current = ""
  element("resume").hidden = true
}
function list(id?: string) {
  const items = saved.length ? saved : [initial]
  profiles.replaceChildren(...items.map(item => new Option(item.name, item.id)), new Option("Create an agent…", "new"))
  profiles.value = id ?? items[0]!.id
  select(profiles.value)
}
function profile(): Profile {
  const name = input("name").value.trim()
  if (!name) throw new Error("Enter a name for this agent.")
  return {
    name, id: profiles.value === "new" ? crypto.randomUUID() : profiles.value,
    style: input("style").value === "detailed" ? "detailed" : "concise",
    instructions: input("instructions").value.trim(),
  }
}
async function save(remove: boolean) {
  try {
    await check()
    const item = remove ? undefined : profile()
    const next = saved.filter(row => row.id !== profiles.value)
    if (item) next.unshift(item)
    localStorage.setItem(key(), JSON.stringify(next))
    saved = next
    list(item?.id)
    status.textContent = remove ? "Agent removed." : "Agent saved in this browser."
    element<HTMLDetailsElement>("settings").open = false
  } catch (e) { error(e) }
}
const post = (path: string, body: object) => fetch(path, {
  method: "POST",
  headers: { "content-type": "application/json", "x-smithers-device-person": user.slice(3) },
  body: JSON.stringify(body), redirect: "error", cache: "no-store", credentials: "same-origin",
})
const api = async (op: string, payload = {}) => {
  const response = await post("/api/me/agent", { user, op, ...payload })
  const data = await response.json().catch(() => ({}))
  if (response.status === 409 && data.code === "connect") {
    setup.hidden = false
    run.disabled = true
    throw new Error("Connect your own model to run this agent.")
  }
  if (response.status === 401 || response.status === 403) {
    lock()
    throw new Error("Sign in again to continue.")
  }
  if (!response.ok) throw new Error("Cloud agents are unavailable. Check your model settings and try again later.")
  return data
}

async function connectModel() {
  if (connect.disabled || setup.hidden) return
  connect.disabled = true
  try {
    await check()
    const provider = input("provider").value
    const model = input("model").value.trim()
    const key = input("api-key").value
    input("api-key").value = ""
    if (!key.trim()) throw new Error("Enter your provider API key.")
    status.textContent = "Saving your connection…"
    const result = await post("/api/me/agent/connect", { provider, model, key })
    if (result.status === 401 || result.status === 403) {
      lock()
      throw new Error("Sign in again to continue.")
    }
    if (result.status === 409) throw new Error("You already have saved connections. Check your active model in Settings.")
    if (result.status === 400) throw new Error("Check the API key and model ID.")
    if (result.status !== 202) throw new Error("Could not save your connection. Try again later.")
    // A write is admitted before the durable model flow commits. Only
    // recheck availability, never resubmit the credential or run a task.
    for (let i = 0; i < 8; i++) {
      await new Promise(resolve => setTimeout(resolve, 750))
      const response = await post("/api/me/agent", { user, op: "status" })
      if (response.status === 409) continue
      if (response.status === 401 || response.status === 403) lock()
      if (!response.ok || (await response.json()).connected !== true) break
      setup.hidden = true
      run.disabled = false
      status.textContent = "Model saved. Enter a task when ready."
      task.focus()
      return
    }
    throw new Error("Connection pending. Reload to check again.")
  } catch (e) { error(e) }
  finally { input("api-key").value = ""; connect.disabled = false }
}

async function execute(resume: boolean) {
  if (pending) return
  pending = true
  try {
    await check()
    const { instructions, style } = profile()
    if (!task.value.trim()) throw new Error("Enter a task.")
    profiles.disabled = task.disabled = run.disabled = true
    element("settings").hidden = element("resume").hidden = send.hidden = answer.hidden = true
    if (!resume) {
      current = crypto.randomUUID()
      await api("start", { id: current, input: { task: task.value.trim(), style, instructions, mode: flowOrigin ? "workflow" : "answer" } })
    }
    status.textContent = "Agent working…"
    // Only read the accepted run. A timeout never starts another paid task.
    for (let i = 0; i < 60; i++) {
      await new Promise(resolve => setTimeout(resolve, 1800))
      const result = await api("read", { id: current })
      if (result.state === "completed" && typeof result.answer === "string") {
        answer.textContent = result.answer
        answer.hidden = false
        status.textContent = "Task complete."
        send.hidden = !flowOrigin
        return
      }
      if (!["pending", "running", "starting", "suspended"].includes(result.state)) throw new Error("The agent stopped without an answer.")
    }
    element("resume").hidden = false
    status.textContent = "Still waiting. Check this result again without restarting the task."
  } catch (e) { error(e) }
  finally {
    pending = false
    profiles.disabled = task.disabled = element("settings").hidden = false
    run.disabled = !setup.hidden
  }
}

async function open() {
  const identity = (await session()).user
  if (!identity) {
    // Keep the Flows opener while GitHub signs in in a separate tab.
    if (flowOrigin) {
      const login = element<HTMLAnchorElement>("login")
      login.target = "_blank"
      login.rel = "noopener"
      window.addEventListener("focus", () => {
        void session().then(result => { if (result.user) location.reload() }).catch(error)
      })
    }
    status.textContent = "Sign in to configure your agent."
    element("login").hidden = false
    return
  }
  if (!identity.id.startsWith("gh:") || identity.id.length <= 3) throw new Error("Sign in with GitHub to continue.")
  user = identity.id
  setup.onsubmit = event => { event.preventDefault(); void connectModel() }
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key()) ?? "[]")
    if (Array.isArray(data)) saved = data.filter(row => row && typeof row.id === "string" &&
      typeof row.name === "string" && typeof row.instructions === "string" && ["concise", "detailed"].includes(row.style))
  } catch { status.textContent = "Saved agents are unavailable in this browser." }
  list()
  element("identity").textContent = "Signed in as " + identity.login
  element("workspace").hidden = false
  profiles.onchange = () => select(profiles.value)
  element("save").onclick = () => void save(false)
  element("remove").onclick = () => void save(true)
  run.onclick = () => void execute(false)
  element("resume").onclick = () => void execute(true)
  if (flowOrigin && opener) {
    run.textContent = "Plan workflow"
    element("notice").textContent = "Review this request from Flows. Your provider may charge for model use. Only the draft you choose to send goes back."
    window.addEventListener("message", event => {
      if (event.source !== opener || event.origin !== flowOrigin || event.data?.type !== "flows-request") return
      if (typeof event.data.task !== "string" || event.data.task.length > 2000 || pending || current) return
      task.value = event.data.task
    })
    opener.postMessage({ type: "agent-ready" }, flowOrigin)
    send.onclick = async () => {
      try {
        await check()
        if (!answer.hidden) opener.postMessage({ type: "agent-plan", plan: answer.textContent }, flowOrigin)
        window.close()
      } catch (e) { error(e) }
    }
  }
  const result = await api("status")
  if (result.connected !== true) throw new Error("Cloud agents are unavailable.")
  status.textContent = "Connected to your model."
  run.disabled = false
}
window.addEventListener("pagehide", () => { input("api-key").value = "" })
window.addEventListener("pageshow", event => { if (event.persisted) location.reload() })
window.addEventListener("focus", () => { if (user) void check().catch(error) })
void open().catch(error)

