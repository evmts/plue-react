import { TOPICS, TRIGGER_FILTERS, tagCard } from "./catalog-tags.mjs"
import { matchesTask } from "./search.mjs"
import { esc, icon } from "./icons.mjs"

// Classify the catalog once, when the library first opens.
export function library(guide, cards) {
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
    const tags = tagCard(cards[el.dataset.index], el.dataset.kind)
    const triggers = [tags.triggerGroup]
    if (tags.installed) triggers.push("installed")
    if (tags.hasApproval) triggers.push("approval")
    el.querySelector(".badges").innerHTML = [tags.topic, ...triggers].map(key =>
      `<span>${esc(labels.get(key))}</span>`).join("") + (tags.installed ? "" : "<span>Skill draft</span>")
    if (cards[el.dataset.index].name === "Eval suite") {
      el.querySelector(".pattern-actions").insertAdjacentHTML("afterbegin",
        '<button class="btn" data-action="project-evals">Project evals</button>')
    }
    el.querySelector("[data-pattern=link]").innerHTML = icon("link", 15) + "Copy link"
    return { el, grid: el.parentElement, name: cards[el.dataset.index].name.toLowerCase(), topic: tags.topic, triggers }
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
  function apply() {
    const query = search.value.trim().toLowerCase()
    let visible = 0
    for (const { el, topic, triggers } of entries) {
      el.hidden = (active.filter !== "all" && active.filter !== el.dataset.kind) ||
        (active.topic !== "all" && active.topic !== topic) ||
        (active.trigger !== "all" && !triggers.includes(active.trigger)) ||
        !matchesTask(cards[el.dataset.index], query, el.dataset.search)
      if (!el.hidden) visible++
    }
    rank(query)
    for (const section of sections) {
      section.hidden = !section.querySelector(".card:not([hidden])")
    }
    guide.querySelector("#visible-count").textContent = visible + (visible === 1 ? " pattern" : " patterns")
    guide.querySelector("#empty").style.display = visible ? "none" : "block"
    guide.scrollTop = 0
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
      apply()
    }
  }
  search.oninput = apply
  return insertOnly => {
    search.value = ""
    for (const kind of Object.keys(groups)) {
      choose(kind, "all")
      guide.querySelector(groups[kind]).scrollLeft = 0
    }
    apply()
    guide.classList.toggle("insert-only", insertOnly)
    guide.showModal()
    search.focus()
  }
}
