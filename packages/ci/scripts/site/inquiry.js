{
  const form = document.querySelector(".inquiry form")
  const kind = form.dataset.kind ?? "inquiry"
  const button = form.querySelector("button")
  const error = form.querySelector("[role=alert]")
  const confirmation = document.querySelector(".inquiry .confirmation")
  const fields = [...form.elements].filter((field) => field.name)
  const label = button.textContent
  // Reuse the receipt key if the response was lost.
  let submissionId
  form.addEventListener("input", (event) => {
    event.target.setCustomValidity("")
    error.textContent = ""
  })
  form.addEventListener("submit", async (event) => {
    if (!window.fetch || !crypto.randomUUID || !window.AbortSignal?.timeout) return
    event.preventDefault()
    if (button.disabled || form.hidden) return
    for (const field of fields) {
      if (field.required && field.value.trim() === "") {
        field.setCustomValidity("Please fill out this field.")
        field.reportValidity()
        return
      }
    }
    window.dispatchEvent(new Event("smithers:" + kind + "_submit"))
    const data = new URLSearchParams(new FormData(form))
    submissionId ??= crypto.randomUUID()
    data.set("submissionId", submissionId)
    error.textContent = ""
    button.textContent = "Sending…"
    button.disabled = true
    for (const field of fields) field.disabled = true
    try {
      const response = await fetch(form.action, {
        method: "POST",
        body: data,
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(20000)
      })
      if (response.status === 429) {
        error.textContent = "Too many requests. Please try again in a minute."
      } else if (response.status === 400) {
        error.textContent = kind === "invite"
          ? "Check your email and enter a public GitHub repository URL like https://github.com/owner/repo."
          : "Check your email address and project details, then try again."
      } else if (response.status === 201 && (await response.json()).received === true) {
        form.reset()
        form.hidden = true
        confirmation.hidden = false
        confirmation.focus()
        window.dispatchEvent(new Event("smithers:" + kind + "_receipt"))
      } else {
        throw new Error("No confirmation")
      }
    } catch {
      error.textContent = "We couldn’t confirm delivery. Your details are still here. Please try again."
    } finally {
      for (const field of fields) field.disabled = false
      button.disabled = false
      button.textContent = label
    }
  })
}
