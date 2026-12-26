import { TOPICS, TRIGGER_FILTERS, tagCard } from "./catalog-tags.mjs"
import { matchesTask } from "./search.mjs"
import { esc, icon } from "./icons.mjs"
import { starter, starterSection } from "./starters.mjs"

// Classify the catalog once, when the library first opens.
// `saved` renders the person's own flows, shown in place of the results.
export function library(guide, cards, saved) {
  guide.querySelector("#catalog").insertAdjacentHTML("afterbegin", starterSection())
  const cardOf = el => starter(el.dataset.starter) ?? cards[el.dataset.index]
  const search = guide.querySelector("#search")
  const groups = { filter: ".filters", topic: "#topics", trigger: "#triggers" }
  const pills = (kind, options) => {
    guide.querySelector(groups[kind]).innerHTML = options.map(({ key, label }) =>
      `<button data-${kind}="${key}">${esc(label)}</button>`).join("")
  }
  pills("topic", TOPICS)
  pills("trigger", TRIGGER_FILTERS)
  const labels = new Map([...TOPICS, ...TRIGGER_FILTERS].map(({ key, label }) => [key, label]))
  const entries = [...guide.querySelectorAll(".card")].map(el => {
    const card = cardOf(el)
    const tags = tagCard(card, el.dataset.kind, card.make?.())
    const triggers = [tags.triggerGroup]
    if (tags.installed) triggers.push("installed")
    if (tags.hasApproval) triggers.push("approval")
    const badges = el.querySelector(".badges"), actions = el.querySelector(".pattern-actions")
    badges.innerHTML = [tags.topic, ...triggers].filter(key => key !== "installed").map(key =>
      `<span>${esc(labels.get(key))}</span>`).join("") + (tags.installed ? "" : "<span>Skill draft</span>")
    if (tags.installed) {
      const ready = `<span class="ready">${esc(labels.get("installed"))}</span>`
      const kind = el.querySelector(".kind")
      if (kind) kind.insertAdjacentHTML("afterend", ready)
      else badges.insertAdjacentHTML("afterbegin", ready)
    }
    // Actions come before metadata and source links, on screen and in tab order.
    actions.after(badges, ...el.querySelectorAll(".source"))
    if (card.name === "Eval suite") {
      actions.querySelector("[data-pattern=insert]").insertAdjacentHTML("afterend",
        '<button class="btn" data-action="project-evals">Project evals</button>')
    }
    const link = el.querySelector("[data-pattern=link]")
    if (link) link.innerHTML = icon("link", 15) + "Copy link"
    return { el, card, grid: el.parentElement, name: card.name.toLowerCase(), topic: tags.topic, triggers }
  })
  const sections = [...guide.querySelectorAll(".section")]
  const catalog = sections[0].parentElement
  // Names answer a search before descriptions. An empty search restores catalog order.
  function rank(query) {
    const score = entry => query && entry.name.includes(query) ? 0 : 1
    for (const entry of entries.toSorted((a, b) => score(a) - score(b))) entry.grid.append(entry.el)
    const best = section => Math.min(...entries.filter(({ el }) => !el.hidden && section.contains(el)).map(score))
    catalog.append(...sections.toSorted((a, b) => query ? best(a) - best(b) || 0 : 0))
  }
  const active = {}
  const filters = guide.querySelector("#filter-toggle"), facets = guide.querySelector("#facets")
  const results = guide.querySelector("#show-results"), clear = guide.querySelector("#clear-filters")
  // Small screens collapse topics and triggers. Wider ones always show them and hide the button.
  const expanded = () => filters.getClientRects().length > 0 && guide.classList.contains("filters-open")
  function expand(open) {
    guide.classList.toggle("filters-open", open)
    filters.setAttribute("aria-expanded", String(open))
  }
  const firstAction = () => catalog.querySelector(
    `.card:not([hidden]) [data-pattern=${guide.classList.contains("insert-only") ? "insert" : "open"}]`)
  function apply() {
    const focused = catalog.contains(document.activeElement)
    const query = search.value.trim().toLowerCase()
    let visible = 0
    for (const { el, card, topic, triggers } of entries) {
      el.hidden = (active.filter !== "all" && active.filter !== el.dataset.kind) ||
        (active.topic !== "all" && active.topic !== topic) ||
        (active.trigger !== "all" && !triggers.includes(active.trigger)) ||
        !matchesTask(card, query, el.dataset.search)
      if (!el.hidden) visible++
    }
    rank(query)
    for (const section of sections) {
      const shown = section.querySelectorAll(".card:not([hidden])").length
      section.hidden = !shown
      section.querySelector(".grid").classList.toggle("single", shown === 1)
    }
    const count = visible + (visible === 1 ? " pattern" : " patterns")
    guide.querySelector("#visible-count").textContent = count
    results.textContent = "Show " + count
    guide.querySelector("#empty").style.display = visible ? "none" : "grid"
    const chosen = ["topic", "trigger"].filter(kind => active[kind] !== "all").length
    const badge = guide.querySelector("#filter-count")
    badge.textContent = chosen
    badge.hidden = !chosen
    filters.setAttribute("aria-label", chosen ? `Filters, ${chosen} applied` : "Filters")
    guide.scrollTop = 0
    // An agent can search while a card holds focus. Reordering cards drops it.
    if (focused && !catalog.contains(document.activeElement)) search.focus()
  }
  function choose(kind, key) {
    active[kind] = key
    for (const button of guide.querySelectorAll(groups[kind] + " button")) {
      const selected = button.dataset[kind] === key
      button.classList.toggle("active", selected)
      button.setAttribute("aria-pressed", String(selected))
    }
  }
  for (const [kind, selector] of Object.entries(groups)) {
    guide.querySelector(selector).onclick = event => {
      const button = event.target.closest("button")
      if (!button) return
      choose(kind, button.dataset[kind])
      const top = guide.scrollTop
      apply()
      // Keep the tapped pill in place while the open panel sits above the results.
      if (kind !== "filter" && expanded()) guide.scrollTop = top
    }
  }
  search.oninput = () => {
    expand(false)
    apply()
  }
  function reset() {
    search.value = ""
    for (const kind of Object.keys(groups)) choose(kind, "all")
    expand(false)
    apply()
  }
  clear.onclick = () => {
    reset()
    search.focus()
  }
  filters.onclick = () => {
    expand(!expanded())
    guide.scrollTop = 0
  }
  function focusResults() {
    expand(false)
    guide.scrollTop = 0
    const target = firstAction() ?? clear
    target.focus()
  }
  results.onclick = focusResults
  guide.addEventListener("keydown", event => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const { key, target } = event
    if (key === "Escape" && expanded() && (target === filters || facets.contains(target))) {
      expand(false)
      filters.focus()
    } else if (key === "ArrowDown" && target === search) {
      focusResults()
    } else if (key === "ArrowUp" && (target === firstAction() || target === clear)) {
      search.focus()
    } else return
    event.preventDefault()
  })
  const mine = guide.querySelector("#my-flows"), toggle = guide.querySelector("[data-action=my-flows]")
  function show(own) {
    mine.innerHTML = own ? saved() : ""
    mine.hidden = !own
    for (const el of guide.querySelectorAll(".toolbar, .facets, .guide-body, #visible-count")) el.hidden = own
    toggle.innerHTML = own ? icon("book", 15) + "All patterns" : icon("file", 15) + "My flows"
    guide.scrollTop = 0
  }
  function open(insertOnly) {
    show(false)
    reset()
    guide.classList.toggle("insert-only", insertOnly)
    guide.showModal()
    search.focus()
  }
  return { open, toggle: () => show(mine.hidden) }
}
