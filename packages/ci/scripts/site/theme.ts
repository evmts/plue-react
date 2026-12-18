import { theme } from "../../src/report/Theme.ts"

export const tokens = theme(":where(.home, .guide, .ci, .response, .lab)")

// Worker pages have a restrictive CSP and must remain readable without assets.
export const responseStyles = tokens + `
.response {
  margin: 0; background: var(--paper); color: var(--ink);
  font: 1rem/1.55 var(--sans); overflow-wrap: anywhere
}
.response main { max-width: 40rem; margin: auto; padding: clamp(2rem,7vw,5rem) 1rem }
.response h1 { letter-spacing: -.04em; margin-bottom: var(--space-2); line-height: 1.1 }
.response a { color: var(--green); text-underline-offset: var(--space-1) }
.response p { color: var(--lead) }
`
