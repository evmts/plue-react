import { templates } from "./flow.mjs"
import { esc, icon } from "./icons.mjs"

const descriptions = {
  review: "Review a pull request diff, then draft requested changes or a summary.",
  research: "Gather evidence for and against a claim, then write a sourced answer.",
  digest: "Collect the week’s commits, draft a digest and wait for approval."
}

// Complete flows shown first in Patterns. Agents address them by template id,
// so they stay out of the generated catalog.
export const starters = Object.entries(descriptions).map(([id, description]) =>
  ({ id, name: templates[id]().name, description, make: templates[id] }))

export const starter = id => starters.find(item => item.id === id)

export function starterSection() {
  return `<section class="section" data-section="starter">
    <div class="section-head"><div class="section-title"><h2>Starters</h2></div></div>
    <div class="grid">${starters.map(({ id, name, description, make }) => {
      const { trigger, steps } = make()
      return `<article class="card starter" data-starter="${id}" data-kind="starter" data-search="${esc((name + " " + description).toLowerCase())}">
        <div class="starter-steps" aria-hidden="true">${[trigger, ...steps].map(step => icon(step.kind, 20)).join(icon("arrow", 14))}</div>
        <div class="card-body"><h3>${esc(name)}</h3><p>${esc(description)}</p><div class="badges"></div>
          <div class="pattern-actions"><button class="btn primary" data-pattern="open">Open flow</button><button class="btn" data-pattern="insert">+ Insert steps</button></div>
        </div>
      </article>`
    }).join("")}</div>
  </section>`
}
