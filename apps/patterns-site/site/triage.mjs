// The schema and validator come from the exact task that will consume the answer.
export function triageForm(row, issue, host, { taskSchema, validateTriage }, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const form = document.createElement("form")
    form.className = "question triage"
    form.dataset.review = ""
    form.noValidate = true
    const prompt = document.createElement("p")
    prompt.textContent = issue
    form.append(prompt)
    for (const name of taskSchema.required) {
      const field = taskSchema.properties[name]
      const label = document.createElement("label")
      label.textContent = { owner: "Owner", priority: "Priority", hours: "Estimated hours (1–40)" }[name]
      const input = document.createElement(field.enum ? "select" : "input")
      input.name = name
      input.required = true
      input.autocomplete = "off"
      if (field.enum) {
        input.append(new Option("Choose priority", ""))
        for (const choice of field.enum) input.append(new Option(choice, choice))
      } else if (field.type === "integer") {
        input.type = "number"
        input.min = "1"
        input.max = "40"
      } else input.maxLength = 60
      label.append(input)
      form.append(label)
    }
    if (host === "cloud") {
      const notice = document.createElement("p")
      notice.className = "muted"
      notice.textContent = "Submit sends this issue and your triage fields to Smithers Cloud."
      form.append(notice)
    }
    const error = document.createElement("p")
    error.setAttribute("role", "alert")
    const submit = document.createElement("button")
    submit.className = "btn primary"
    submit.textContent = "Submit triage"
    form.append(error, submit)
    const cancel = () => { form.remove(); reject(signal.reason) }
    signal.addEventListener("abort", cancel, { once: true })
    form.onsubmit = event => {
      event.preventDefault()
      const data = Object.fromEntries(new FormData(form))
      try {
        const answer = validateTriage({ ...data, owner: data.owner.trim(), hours: Number(data.hours) })
        signal.removeEventListener("abort", cancel)
        form.remove()
        resolve(answer)
      } catch (cause) {
        error.textContent = cause.message
        error.scrollIntoView({ block: "nearest" })
      }
    }
    row.append(form)
    row.open = true
    form.scrollIntoView({ block: "nearest" })
    form.elements.owner.focus({ preventScroll: true })
  })
}
