for (const button of document.querySelectorAll(".prompt button")) {
  const prompt = document.getElementById(button.getAttribute("aria-describedby"))
  const status = button.querySelector("span")
  const label = status.textContent
  let reset
  button.hidden = false
  const preview = prompt.parentElement.closest(".prompt > details")
  if (preview) {
    button.parentElement.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !preview.open) return
      preview.open = false
      preview.querySelector("summary").focus()
    })
  }
  button.addEventListener("click", async () => {
    clearTimeout(reset)
    try {
      await navigator.clipboard.writeText(prompt.textContent)
      status.textContent = "Copied"
    } catch {
      if (preview) preview.open = true
      const selection = window.getSelection()
      selection.selectAllChildren(prompt)
      status.textContent = "Selected · copy manually"
    }
    reset = setTimeout(() => {
      status.textContent = label
    }, 2500)
  })
}
