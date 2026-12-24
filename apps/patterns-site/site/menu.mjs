// A button that discloses a short list of commands. New flow, Play and More share it.
// `within` is the area the menu must fit: the canvas clips its children, the header does not.
export function mountMenu(trigger, menu, { within = document.body, align = "start" } = {}) {
  const inside = target => target instanceof Node && (menu.contains(target) || trigger.contains(target))
  const items = () => [...menu.querySelectorAll("button:not(:disabled)")].filter(el => el.getClientRects().length)

  function place() {
    if (menu.hidden) return
    menu.style.left = "0"
    const area = within.getBoundingClientRect(), anchor = menu.parentElement.getBoundingClientRect()
    const box = menu.getBoundingClientRect()
    const wanted = align === "end" ? anchor.right - box.width : anchor.left
    const left = Math.max(area.left + 8, Math.min(wanted, area.right - box.width - 8))
    menu.style.left = left - anchor.left + "px"
    menu.style.maxHeight = area.bottom - box.top - 8 + "px"
  }
  function toggle(open) {
    menu.hidden = !open
    trigger.setAttribute("aria-expanded", String(open))
    place()
    if (open) items()[0]?.focus({ preventScroll: true })
  }
  const dismiss = event => { if (!menu.hidden && !inside(event.target)) toggle(false) }

  new ResizeObserver(place).observe(within)
  trigger.addEventListener("click", () => toggle(menu.hidden))
  // The canvas pans on wheel and cancels native scrolling.
  menu.addEventListener("wheel", event => event.stopPropagation())
  // The command hides with its menu. Focus the trigger before the delegated
  // action runs, so a dialog it opens has a visible place to return to. iOS
  // never focuses a tapped button by itself.
  menu.addEventListener("click", event => {
    if (!event.target.closest("button")) return
    trigger.focus({ preventScroll: true })
    toggle(false)
  })
  for (const el of [trigger, menu]) {
    el.addEventListener("focusout", event => {
      if (event.relatedTarget) dismiss({ target: event.relatedTarget })
    })
  }
  // iOS sends no click for a tap on plain content, so pointerdown dismisses too.
  for (const type of ["pointerdown", "click"]) document.addEventListener(type, dismiss, true)
  // Handled first, so one Escape closes the menu and not what is behind it.
  window.addEventListener("keydown", event => {
    if (document.querySelector("dialog:modal")) return
    const active = document.activeElement
    if (menu.hidden) {
      if (event.key !== "ArrowDown" || active !== trigger) return
      toggle(true)
    } else if (event.key === "Escape") {
      trigger.focus({ preventScroll: true })
      toggle(false)
    } else {
      const list = items(), at = list.indexOf(active)
      const next = { ArrowDown: at + 1, ArrowUp: at < 0 ? -1 : at - 1, Home: 0, End: -1 }[event.key]
      if (next === undefined || !inside(active)) return
      list.at(next % list.length)?.focus()
    }
    event.preventDefault()
    event.stopImmediatePropagation()
  }, true)
}
