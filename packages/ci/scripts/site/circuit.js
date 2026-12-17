// Radio buttons and CSS own the plan. Replaying the same edit only replays its feedback.
for (const circuit of document.querySelectorAll(".circuit")) {
  const motion = matchMedia("(prefers-reduced-motion: reduce)")
  const compact = matchMedia("(max-width: 760px)")
  const inputs = Array.from(circuit.querySelectorAll(".edits input"))
  const active = new Set()

  function reset() {
    for (const animation of active) animation.cancel()
    active.clear()
    circuit.querySelectorAll(".pulse").forEach((pulse) => pulse.remove())
  }

  function play(node, frames, duration, delay = 0, easing = "ease-in-out") {
    const animation = node.animate(frames, { duration, delay, easing, fill: "backwards" })
    active.add(animation)
    animation.onfinish = () => {
      active.delete(animation)
      if (node.classList.contains("pulse")) node.remove()
    }
  }

  function signal(wire, color, delay) {
    const pulse = wire.cloneNode()
    pulse.setAttribute("class", "pulse")
    pulse.setAttribute("pathLength", "100")
    pulse.setAttribute("stroke", "currentColor")
    pulse.style.color = color
    wire.after(pulse)
    play(pulse, { strokeDashoffset: [20, -101] }, 360, delay, "linear")
  }

  motion.addEventListener("change", () => {
    reset()
    if (motion.matches) circuit.getAnimations({ subtree: true }).forEach((animation) => animation.cancel())
  })
  compact.addEventListener("change", reset)
  circuit.querySelector(".edits").addEventListener("click", (event) => {
    const index = inputs.indexOf(event.target)
    if (index < 0) return
    reset()
    if (motion.matches) return

    const routes = compact.matches ? ".vertical" : ".routes"
    const input = circuit.querySelectorAll(routes + " .input-wire")[index]
    const outputs = circuit.querySelectorAll(routes + " .output-wire")
    const plan = circuit.querySelector("[data-edit=\"" + event.target.value + "\"]")
    play(event.target.nextElementSibling, {
      transform: ["scale(.96)", compact.matches ? "scaleY(1.04)" : "scale(1.025)", "scale(1)"]
    }, 250)
    signal(input, "var(--fill)", 0)
    play(
      circuit.querySelector(".processor"),
      {
        transform: ["translateY(0)", "translateY(6px)", "translateY(-9px)", "translateY(0)"],
        filter: ["brightness(1)", "brightness(1.6)", "brightness(1)"]
      },
      400,
      165
    )
    play(
      circuit.querySelector(".wave"),
      {
        transform: ["scale(.9)", "scale(1.42)"],
        opacity: [0, .8, 0]
      },
      440,
      240
    )

    plan.querySelectorAll("div").forEach((result, i) => {
      const delay = i * 72
      if (outputs[i]) {
        const reuse = result.classList.contains("reuse")
        signal(outputs[i], compact.matches || reuse ? "var(--fill)" : "var(--ink)", 300 + delay)
      }
      play(
        result,
        {
          transform: [compact.matches ? "translateY(-5px)" : "translateX(-6px)", "translate(0)"],
          opacity: [.48, 1]
        },
        230,
        470 + delay
      )
      play(result.querySelector("span"), { transform: ["scale(1)", "scale(1.14)", "scale(1)"] }, 250, 535 + delay)
    })
  })
}
