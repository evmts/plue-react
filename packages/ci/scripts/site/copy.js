for (const button of document.querySelectorAll(".prompt button")) {
  const prompt = document.getElementById(button.getAttribute("aria-describedby"))
  const status = button.querySelector("span")
  let reset
  button.hidden = false
  button.addEventListener("click", async () => {
    clearTimeout(reset)
    try {
      await navigator.clipboard.writeText(prompt.textContent)
      status.textContent = "Copied"
    } catch {
      const selection = window.getSelection()
      selection.selectAllChildren(prompt)
      status.textContent = "Selected · copy manually"
    }
    reset = setTimeout(() => {
      status.textContent = "Copy prompt"
    }, 2500)
  })
}
