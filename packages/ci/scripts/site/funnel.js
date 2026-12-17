// Keep measurement independent of the UI, including blocked storage and failed requests.
{
  const settings = document.querySelector(".measurement")
  const count = settings.querySelector("[name=count-views]")
  const returns = settings.querySelector("[name=count-returns]")
  const dailyKey = "ci.daily"
  const disabledKey = "ci.disabled"
  const previousKey = "ci.return-day"
  const utcDay = () => Math.floor(Date.now() / 86400000)
  const allowed = () => navigator.doNotTrack !== "1" && !navigator.globalPrivacyControl
  function measure(stage, voluntary = false) {
    try {
      if (!allowed() || !count.checked || localStorage.getItem(disabledKey)) return
      const day = utcDay()
      const [saved, visitor] = (localStorage.getItem(dailyKey) ?? "").split(":")
      const id = saved === String(day) && /^[0-9a-f-]{36}$/.test(visitor) ? visitor : crypto.randomUUID()
      if (id !== visitor) localStorage.setItem(dailyKey, day + ":" + id)
      return fetch("/api/funnel", {
        method: "POST",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(voluntary ? { visitor: id, stage, voluntary } : { visitor: id, stage }),
        signal: AbortSignal.timeout(8000),
        keepalive: true
      }).catch(() => {})
    } catch {
      // A blocked API must never interrupt copying, reporting or sending a message.
    }
  }

  function recordVisit() {
    measure(settings.dataset.page)
    if (!returns.checked || !localStorage.getItem(previousKey)) return
    const today = utcDay()
    const elapsed = today - Number(localStorage.getItem(previousKey))
    localStorage.setItem(previousKey, String(today))
    measure("return_opt_in")
    if (elapsed > 0 && elapsed <= 7) measure("return_7d")
  }

  function setupFeedback() {
    const section = document.querySelector(".outcome")
    if (!section) return
    section.hidden = !count.checked
    count.addEventListener("change", () => {
      section.hidden = !count.checked
    })
    const form = section.querySelector("form")
    const status = section.querySelector("[role=status]")
    const button = form.querySelector("button")
    const choice = form.querySelector("select")
    form.addEventListener("submit", async (event) => {
      event.preventDefault()
      if (button.disabled || !choice.value) return
      button.disabled = choice.disabled = true
      status.textContent = "Sending…"
      const result = await measure(choice.value, true)
      if (result?.status === 204 || result?.status === 409) {
        form.hidden = true
        status.textContent = result.status === 204
          ? "Thanks for sharing your answer."
          : "We already received an answer today."
        status.focus()
      } else {
        status.textContent = "We couldn’t confirm delivery. Please try again."
        button.disabled = choice.disabled = false
      }
    })
  }

  function setup() {
    if (
      !allowed() || !crypto.randomUUID || !window.fetch || !window.AbortSignal?.timeout ||
      !/^https?:$/.test(location.protocol)
    ) return
    count.checked = !localStorage.getItem(disabledKey)
    returns.disabled = !count.checked
    returns.checked = count.checked && !!localStorage.getItem(previousKey)
    count.addEventListener("change", () => {
      returns.disabled = !count.checked
      if (count.checked) {
        localStorage.removeItem(disabledKey)
        recordVisit()
      } else {
        returns.checked = false
        localStorage.setItem(disabledKey, "1")
        localStorage.removeItem(dailyKey)
        localStorage.removeItem(previousKey)
      }
    })
    returns.addEventListener("change", () => {
      if (returns.checked) {
        localStorage.setItem(previousKey, String(utcDay()))
        measure("return_opt_in")
      } else localStorage.removeItem(previousKey)
    })
    setupFeedback()
    settings.hidden = false
    if (location.hash !== "#contact" || settings.dataset.page !== "home") recordVisit()
    document.querySelector(".circuit .edits")?.addEventListener("click", (event) => {
      if (event.target.matches("input")) measure("demo")
    })
    document.querySelector(".prompt details")?.addEventListener("toggle", (event) => {
      if (event.target.open) measure("prompt_preview")
    })
    document.querySelector(".inquiry form")?.addEventListener(
      "input",
      () => measure(settings.dataset.page === "invite" ? "invite_start" : "inquiry_start"),
      { once: true }
    )
    for (const link of document.querySelectorAll("a[href^=\"https://github.com/smithersai/smithers\"]")) {
      link.addEventListener("click", () => measure("github"))
    }
    for (
      const stage of [
        "prompt_copy",
        "benchmark_copy",
        "setup_copy",
        "copy_fallback",
        "invite_submit",
        "invite_receipt",
        "inquiry_submit",
        "inquiry_receipt"
      ]
    ) {
      window.addEventListener("smithers:" + stage, () => measure(stage))
    }
    window.addEventListener("smithers:report-open", () => measure("report_open"))
    window.addEventListener("smithers:report-accepted", () => measure("report_receipt"))
  }
  try {
    setup()
  } catch {
    settings.hidden = true
  }
}
