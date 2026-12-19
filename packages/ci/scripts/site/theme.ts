import { type PaperRole, paperTokens } from "@smthrs/ui/design"

const { light, dark, common } = paperTokens
const scope = ":where(.home, .guide, .ci, .response, .lab)"

// Keep the CI vocabulary used by the diagrams, controls and Worker views.
const colors = (palette: Record<PaperRole, string>) => `
  --paper: ${palette.paper}; --surface: ${palette.surface}; --wash: ${palette.wash};
  --ink: ${palette.ink}; --muted: ${palette.muted}; --line: ${palette.line};
  --rule: ${palette.rule}; --focus: ${palette.focus}; --green: ${palette.success};
  --bad: ${palette.danger}; --warning: ${palette.warning}; --run: ${palette.run}; --ran: ${palette.ran};`

export const tokens = `
${scope} {
  color-scheme: light dark;
  --sans: ${common.sans}; --mono: ${common.mono};
  --space-1: ${common.space}; --space-2: calc(2 * var(--space-1)); --space-3: calc(3 * var(--space-1));
  --space-4: calc(4 * var(--space-1)); --space-5: calc(5 * var(--space-1)); --space-6: calc(6 * var(--space-1));
  --r-1: ${common.control}; --r-2: var(--space-2); --r-3: ${common.card}; --r-full: 999px;
  --target: ${common.target};
${colors(light)}
  --lead: color-mix(in srgb, var(--ink) 70%, var(--muted));
  --fill: var(--green); --soft: color-mix(in srgb, var(--green) 8%, var(--surface));
  --shadow: color-mix(in srgb, ${dark.paper} 12%, transparent);
}
@media (prefers-color-scheme: dark) {
  ${scope} {${colors(dark)}
  }
}
.guide {
  --panel: ${dark.surface}; --on-panel: ${dark.ink};
  --panel-action: ${light.wash}; --panel-ink: ${light.ink};
}
.guide .panel-action:focus-visible { outline-color: ${dark.focus} }
${scope} :focus-visible {
  outline: 3px solid var(--focus); outline-offset: var(--space-1)
}
`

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
