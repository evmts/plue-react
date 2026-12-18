// Deliberately outside the public site build. Mount only in the isolated evaluation.
export function mountJourney(container) {
  const key = "ci-voluntary-v1"
  const today = () => new Date().toISOString().slice(0, 10)
  const privateMode = () => navigator.globalPrivacyControl || navigator.doNotTrack === "1"
  const current = () => {
    try {
      const session = JSON.parse(sessionStorage.getItem(key))
      if (session && session.day === today() && !privateMode()) return session
      if (session) sessionStorage.removeItem(key)
    } catch {
      // Unavailable storage means no participation.
    }
  }
  if (privateMode()) return
  const note = document.createElement("p")
  note.textContent = "Optional. Share prompt copies and waitlist clicks, submissions and confirmations on this site. " +
    "Share local starts and results only with the buttons below. A random ID lasts in this tab until midnight UTC. " +
    "On access we remove records older than the previous 30 UTC days. Stop sharing at any time to prevent future events."
  const status = document.createElement("p")
  status.role = "status"
  container.append(note, status)

  async function send(stage, session = current()) {
    if (!session || privateMode() || session.day !== today()) return false
    try {
      const response = await fetch("/api/funnel", {
        method: "POST", credentials: "omit", referrerPolicy: "no-referrer",
        redirect: "error", keepalive: true, signal: AbortSignal.timeout(5000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ visitor: session.visitor, day: session.day, consent: true, stage })
      })
      return response.status === 204
    } catch {
      return false
    }
  }

  function button(label, action) {
    const control = document.createElement("button")
    control.type = "button"
    control.textContent = label
    control.onclick = action
    container.append(control)
    return control
  }
  const start = button("Start sharing", async () => {
    start.disabled = true
    try {
      const session = { day: today(), visitor: crypto.randomUUID() }
      if (await send("interest", session)) {
        sessionStorage.setItem(key, JSON.stringify(session))
      }
    } catch {
      // Keep the site usable without storage.
    }
    start.disabled = false
    refresh()
    status.textContent = current() ? "Sharing is on." : "Sharing unavailable."
  })
  const stop = button("Stop sharing", () => {
    sessionStorage.removeItem(key)
    refresh()
    status.textContent = "Sharing stopped."
  })
  function share(label, stage) {
    return button(label, async () => {
      const session = current()
      const accepted = await send(stage, session)
      refresh()
      if (session && current()?.visitor === session.visitor) {
        status.textContent = accepted ? "Report received." : "Report could not be confirmed."
      }
    })
  }
  const controls = [
    stop, share("I started a local run", "local_start"),
    share("My local run succeeded", "local_success"), share("My local run was blocked", "local_blocked")
  ]
  function refresh() {
    const active = Boolean(current())
    start.hidden = active
    for (const control of controls) control.hidden = !active
  }
  refresh()
  window.addEventListener("pageshow", refresh)
  for (const name of ["benchmark_copy", "setup_copy", "prompt_copy"]) {
    window.addEventListener("smithers:" + name, () => void send("copy"))
  }
  for (const name of ["submit", "receipt"]) {
    window.addEventListener("smithers:invite_" + name, () => void send("waitlist_" + name))
  }
  document.addEventListener("click", event => {
    if (event.target.closest?.('a[href="/invite"]')) void send("waitlist_click")
  })
}
