// An isolated browser page. Agent settings stay on the signed-in site. Flows
// can request a plan, but only the person can start it and share the result.
interface Profile { id: string; name: string; instructions: string; style: "concise" | "detailed" }
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const input = (id: string) => element<HTMLInputElement>(id)
const profiles = element<HTMLSelectElement>("profiles")
const status = element("status")
const task = element<HTMLTextAreaElement>("task")
const answer = element("answer")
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
const check = async () => {
  if ((await session()).user?.id !== user) {
    element("workspace").hidden = true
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
const api = async (op: string, payload = {}) => {
  const response = await fetch("/api/me/agent", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ user, op, ...payload }), redirect: "error", cache: "no-store",
  })
  const data = await response.json().catch(() => ({}))
  if (response.status === 409 && data.code === "connect") {
    element("setup").hidden = false
    run.disabled = true
    throw new Error("Connect your own model to run this agent.")
  }
  if (response.status === 401 || response.status === 403) {
    element("workspace").hidden = true
    throw new Error("Sign in again to continue.")
  }
  if (!response.ok) throw new Error("Cloud agents are unavailable. Check your model settings and try again later.")
  return data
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
    run.disabled = !element("setup").hidden
  }
}

async function open() {
  const identity = (await session()).user
  if (!identity) {
    status.textContent = "Sign in to configure your agent."
    element("login").hidden = false
    return
  }
  user = identity.id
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
window.addEventListener("pageshow", event => { if (event.persisted) location.reload() })
window.addEventListener("focus", () => { if (user) void check().catch(error) })
void open().catch(error)

