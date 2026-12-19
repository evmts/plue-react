import { badge, button, card, field, segment } from "@smthrs/ui/effect"
import { paperTokens } from "@smthrs/ui/design"
import { Effect } from "effect"

const shared = { group: "Smithers UI", surface: "paper", file: "packages/smithers/ui/src/design/effect.ts" }

function settings(h, state) {
  const busy = state === "busy"
  const invalid = state === "invalid"
  return h.form.children(card(h, {
    title: "Run checks",
    description: "acme/storefront",
    action: badge(h, busy ? "Running" : "Preview", busy ? "warning" : "success"),
    content: h.div.class("settings").children(
      field(h, {
        name: "branch", label: "Branch", placeholder: "main", required: true, disabled: busy,
        error: invalid ? "Enter a branch name." : undefined
      }),
      segment(h, {
        name: "scope", label: "Checks", value: "affected",
        options: [{ value: "affected", label: "Affected" }, { value: "all", label: "All" }]
      })
    ),
    footer: h.div.class("actions").children(
      button(h, busy ? "Running…" : "Run checks", { type: "submit", variant: "solid", busy }),
      button(h, "Reset", { type: "reset", variant: "outline", disabled: busy })
    )
  }))
}

function actions(h, size) {
  return card(h, {
    title: "Buttons",
    content: h.div.class("actions").children(
      ...["default", "solid", "secondary", "outline", "ghost", "link", "destructive"].map(variant =>
        button(h, variant[0].toUpperCase() + variant.slice(1), { variant, size })),
      button(h, "Disabled", { disabled: true, size })
    ),
    footer: h.output.attr("aria-live", "polite").children("Choose a button")
  })
}

function roles(h, scheme) {
  const entries = scheme === "roles" ? Object.keys(paperTokens.light) : Object.keys(paperTokens.common)
  return card(h, {
    title: scheme === "roles" ? "Color roles" : "Type and geometry",
    content: h.div.class("swatches").children(...entries.map(key =>
      h.button.attr("type", "button").attr("data-token", "--sm-" + key).children(
        scheme === "roles" && h.i.attr("style", "background:var(--sm-" + key + ")"),
        h.code.children("--sm-" + key), h.small.children("")
      )
    ))
  })
}

export const paperExamples = [
  { ...shared, id: "paper", title: "Run settings", icon: "form", view: settings,
    variants: { Ready: "ready", Invalid: "invalid", Busy: "busy" },
    help: "Enter a branch and use the arrow keys to change the scope. Submit to preview the selection.",
    usage: 'import { card, field } from "@smthrs/ui/effect"\nimport "@smthrs/ui/design.css"\n\ncard(h, { title: "Run checks", content: field(h, { name: "branch", label: "Branch" }) })' },
  { ...shared, id: "buttons", title: "Button variants", icon: "field", view: actions,
    variants: { Default: "default", Small: "sm", Large: "lg" },
    help: "Tab through the variants and press Enter to select one.",
    usage: 'button(h, "Run checks", { variant: "solid", onClick: () => Run() })' },
  { ...shared, id: "badges", title: "Status badges", icon: "tag",
    help: "Compare the same status labels on a card or directly on Paper.",
    variants: { Card: "card", Canvas: "canvas" },
    view: (h, state) => {
      const content = h.div.class("actions").children(...[
        ["Ready", "default"], ["Queued", "secondary"], ["Skipped", "outline"], ["Reused", "success"],
        ["Pending", "warning"], ["Failed", "destructive"], ["Cancelled", "muted"]
      ].map(([label, variant]) => badge(h, label, variant)))
      return state === "card" ? card(h, { title: "Checks", content }) : content
    },
    usage: 'badge(h, "Reused", "success")' },
  { ...shared, id: "paper-tokens", title: "Paper tokens", icon: "palette", view: roles,
    file: "packages/smithers/ui/src/design/tokens.ts",
    variants: { Colors: "roles", Foundations: "common" },
    help: "Select a token to copy its CSS variable.",
    usage: 'import { paperVars } from "@smthrs/ui/design"\n\nconst style = { color: paperVars.ink, background: paperVars.surface }' }
]

export async function paperSample(item, value) {
  await import("vibelang/register")
  const { renderPaper } = await import("@smthrs/ui/effect/server")
  const body = await Effect.runPromise(renderPaper(h => item.view(h, value)))
  return { body, surface: "paper" }
}
