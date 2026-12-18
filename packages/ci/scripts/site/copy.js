for (const button of document.querySelectorAll(".prompt button")) {
  const prompt = document.getElementById(button.getAttribute("data-copy-target"))
  const status = button.querySelector("[aria-live]")
  const label = status.textContent
  let reset
  button.hidden = false
  const preview = prompt.parentElement.closest(".prompt > details")
  const hint = preview?.querySelector("summary")
  const firstLine = prompt.textContent.trim().split("\n", 1)[0].replace(/^#+\s*/, "").split(". ", 1)[0]
  const excerpt = hint && matchMedia("(hover: hover)").matches
    ? "“ " + firstLine + "… ”"
    : "Preview prompt"
  if (preview) {
    hint.classList.add("hint")
    hint.textContent = excerpt
    button.parentElement.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !preview.open) return
      preview.open = false
      hint.focus()
    })
  }
  button.addEventListener("click", async () => {
    clearTimeout(reset)
    try {
      await navigator.clipboard.writeText(prompt.textContent)
      status.textContent = "Copied"
      const stage = prompt.id === "prompt-benchmark" ?
        "benchmark_copy"
        : prompt.id === "prompt-setup"
        ? "setup_copy"
        : "prompt_copy"
      window.dispatchEvent(new Event("smithers:" + stage))
      if (hint) {
        button.classList.remove("manual")
        hint.textContent = "✓ Paste into your coding agent"
        hint.classList.add("copied")
      }
    } catch {
      if (preview) {
        hint.classList.remove("copied")
        hint.textContent = "Preview prompt"
        preview.open = true
        button.classList.add("manual")
      }
      const selection = window.getSelection()
      selection.selectAllChildren(prompt)
      status.textContent = "Selected · copy manually"
      window.dispatchEvent(new Event("smithers:copy_fallback"))
    }
    reset = setTimeout(() => {
      status.textContent = label
      if (hint) {
        button.classList.remove("manual")
        hint.classList.remove("copied")
        hint.textContent = excerpt
      }
    }, 2500)
  })
}
