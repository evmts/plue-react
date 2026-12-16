for (const button of document.querySelectorAll(".prompt button")) {
  const prompt = document.getElementById(button.getAttribute("aria-describedby"))
  const status = button.querySelector("span")
  const label = status.textContent
  let reset
  button.hidden = false
  button.parentElement.addEventListener("keydown", (event) => {
    if (event.key === "Escape") prompt.classList.add("dismissed")
  })
  for (const event of ["mouseenter", "focus"]) {
    button.addEventListener(event, () => prompt.classList.remove("dismissed"))
  }
  button.addEventListener("click", async () => {
    clearTimeout(reset)
    try {
      await navigator.clipboard.writeText(prompt.textContent)
      status.textContent = "Copied"
    } catch {
      prompt.classList.remove("dismissed")
      const preview = prompt.closest("details")
      if (preview) preview.open = true
      prompt.classList.add("manual")
      const selection = window.getSelection()
      selection.selectAllChildren(prompt)
      status.textContent = "Selected · copy manually"
    }
    reset = setTimeout(() => {
      status.textContent = label
    }, 2500)
  })
}
