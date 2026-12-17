{
  const panel = document.querySelector("#report-issue")
  const form = panel.querySelector("form")
  const field = form.querySelector("textarea")
  const send = form.querySelector("button")
  const status = panel.querySelector("[role=status]")
  const notify = (event) => window.dispatchEvent(new Event("smithers:report-" + event))
  panel.addEventListener("toggle", () => {
    if (panel.open) notify("open")
  })
  field.addEventListener("input", () => {
    field.setCustomValidity("")
    status.textContent = ""
  })
  form.addEventListener("submit", async (event) => {
    event.preventDefault()
    if (send.disabled) return
    const summary = field.value.trim()
    // A last check for common paste mistakes. Never collect logs or location.href.
    const sensitive =
      /@|[\\/]|\b(?:authorization|bearer|token|password|secret|api[_-]?key)\s*[:= ]|\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)\S+|-----BEGIN/i
    if (!summary || summary.length > 500 || sensitive.test(summary)) {
      field.setCustomValidity("Use a short description without links, addresses, paths or credentials.")
      field.reportValidity()
      return
    }
    field.readOnly = true
    send.disabled = true
    status.textContent = "Sending…"
    try {
      const response = await fetch("https://bugs.smithers.sh/api/bugs", {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ summary, source: "smithers-ci-docs", reporter: "human", page: form.dataset.page }),
        signal: AbortSignal.timeout(10000)
      })
      if (response.status === 429) {
        status.textContent = "Too many reports. Try again later."
        return
      }
      if (response.status !== 201) throw new Error()
      const receipt = await response.json()
      if (typeof receipt?.id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(receipt.id)) throw new Error()
      form.hidden = true
      field.value = ""
      status.textContent = "Report sent. Receipt " + receipt.id
      status.focus()
      notify("accepted")
    } catch {
      status.textContent = "Delivery not confirmed. Keep your draft and check with support before retrying."
    } finally {
      if (!form.hidden) {
        field.readOnly = false
        send.disabled = false
      }
    }
  })
  form.hidden = false
}
