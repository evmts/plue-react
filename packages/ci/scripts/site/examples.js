for (const panel of document.querySelectorAll(".package-example")) {
  const choices = Array.from(panel.querySelectorAll("input"))
  const toggle = panel.querySelector("button")
  const motion = matchMedia("(prefers-reduced-motion: reduce)")
  let visible = false
  let playing = !motion.matches
  let timer

  function schedule() {
    clearInterval(timer)
    if (!playing || !visible || document.hidden) return
    timer = setInterval(() => {
      const current = choices.findIndex((input) => input.checked)
      choices[(current + 1) % choices.length].checked = true
    }, 8000)
  }

  function setPlaying(value) {
    playing = value
    toggle.title = playing ? "Pause examples" : "Play examples"
    toggle.setAttribute("aria-label", toggle.title)
    toggle.classList.toggle("paused", !playing)
    schedule()
  }

  toggle.hidden = false
  setPlaying(playing)
  toggle.addEventListener("click", () => setPlaying(!playing))
  panel.addEventListener("change", () => setPlaying(false))
  panel.addEventListener("focusin", (event) => {
    if (event.target.matches("input")) setPlaying(false)
  })
  panel.addEventListener("pointerdown", (event) => {
    if (event.target.closest("pre, label")) setPlaying(false)
  })
  motion.addEventListener("change", () => {
    if (motion.matches) setPlaying(false)
  })
  document.addEventListener("visibilitychange", schedule)
  new IntersectionObserver(([entry]) => {
    visible = entry.intersectionRatio >= 0.25
    schedule()
  }, { threshold: 0.25 }).observe(panel)
}
