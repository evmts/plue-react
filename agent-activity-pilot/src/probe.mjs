/**
 * Watches the page from outside the code under test: every focus change with its cause, and
 * every text change a live region exposes. A region that arrives already holding text is
 * logged apart, because screen readers often stay silent about it.
 */
const REGION = '[aria-live]:not([aria-live="off"]), [role="status"]:not([aria-live]), [role="alert"]:not([aria-live])'

export function installProbe(clock = () => performance.now()) {
  const log = { focus: [], announcements: [], bornWithText: [] }
  const name = (element) => element === null || element === document.body
    ? "body"
    : element.getAttribute("data-probe") ?? `${element.closest("[data-subject]")?.getAttribute("data-subject") ?? ""}/${element.getAttribute("data-slot") ?? element.tagName.toLowerCase()}`
  let last = document.activeElement
  let lastName = name(last) // Named while still on the page: a removed button has no toast around it.
  let byUser = false
  const turn = new MessageChannel()
  turn.port1.onmessage = () => { byUser = false }
  const acted = (event) => {
    if (!event.isTrusted) return
    byUser = true
    turn.port2.postMessage(0)
  }
  for (const type of ["keydown", "pointerdown", "click"]) window.addEventListener(type, acted, true)
  const check = () => {
    const now = document.activeElement
    if (now === last) return
    log.focus.push({ at: clock(), from: lastName, to: name(now), cause: byUser ? "person" : "agent" })
    last = now
    lastName = name(now)
  }
  window.addEventListener("focusin", check, true)
  new MutationObserver((records) => {
    check()
    const heard = new Map()
    for (const record of records) {
      const nodes = record.type === "childList" ? [...record.addedNodes] : record.type === "characterData" ? [record.target] : []
      for (const node of nodes) {
        const text = node.textContent.trim()
        if (text === "") continue
        const holder = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement
        const region = record.type === "childList" ? record.target.closest?.(REGION) : holder?.closest(REGION)
        if (region) heard.set(region, [...(heard.get(region) ?? []), text])
        else if (node.nodeType === Node.ELEMENT_NODE) {
          for (const born of [...(node.matches(REGION) ? [node] : []), ...node.querySelectorAll(REGION)]) {
            if (born.textContent.trim() !== "") log.bornWithText.push({ at: clock(), text: born.textContent.trim() })
          }
        }
      }
    }
    for (const [region, texts] of heard) {
      const live = region.getAttribute("aria-live") ?? (region.getAttribute("role") === "alert" ? "assertive" : "polite")
      log.announcements.push({ at: clock(), level: live, text: texts.join(" ") })
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true })
  return log
}
