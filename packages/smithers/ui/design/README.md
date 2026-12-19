# Smithers Paper

Load `@smthrs/ui/design.css` once. Put `class="sm-paper"` on the surface and
optionally add `sm-grid` for the canvas. Set `data-theme="light"` or
`data-theme="dark"` on that surface to override the OS. Use Geist and GeistMono
from the CI site font loader, or keep the system fallbacks.

- `@smthrs/ui/design` exports `paperTokens`, `paperVars` and `PaperRole`.
  Use `paperVars.ink` or CSS `var(--sm-ink)`. Roles include paper, surface,
  wash, ink, muted, line, rule, brand, onBrand, focus, success, warning,
  danger, run and ran. Fonts are `--sm-sans` and `--sm-mono`.
- `@smthrs/ui/effect` exports `button(h, label, options?)`,
  `badge(h, label, variant?)`, `field(h, { name, label, ... })`,
  `card(h, { title, description?, action?, content, footer? })` and
  `segment(h, { name, label, options, value })` for Effect UI Html.H.
- React hosts keep Button, Badge, Input, Card and their existing props from
  `@smthrs/ui`. Both renderers use the same slots and variant classes.
- Static docs can copy `design/paper.css` or run `node design/build.mjs --export <directory>`
  from this package to export paper.css and paper.json together.

## Use in a view

The catalog entries are `@smthrs/ui` for React and `@effect/ui` for Effect UI.
Both use the package's Button and Badge CVA recipes. The native input, radio
group and button support keyboard navigation without client scripting.

```ts
import { badge, button, card, field, segment } from "@smthrs/ui/effect"
import "@smthrs/ui/design.css"

// Inside an Html.component view, return messages to the host's update function.
const view = (h, model) => h.div.class("sm-paper").children(card(h, {
  title: "Checks",
  action: badge(h, "Ready", "success"),
  content: h.div.children(
    field(h, { name: "branch", label: "Branch", value: model.branch,
      onInput: branch => ({ _tag: "Branch", branch }) }),
    segment(h, { name: "scope", label: "Scope", value: model.scope,
      options: [{ value: "all", label: "All" }, { value: "affected", label: "Affected" }],
      onChange: scope => ({ _tag: "Scope", scope }) })
  ),
  footer: button(h, "Run", { variant: "solid", busy: model.busy,
    onClick: () => ({ _tag: "Run" }) })
}))
```

Buttons default to `type="button"`. For native forms pass `type: "submit"` or
`"reset"`. Use unique field ids and group names within a form. A field's
`error` connects the message with `aria-describedby`. For a static form omit
`onChange` and `onInput` and let native controls own their edits.

```tsx
import { Button, Card, CardContent, CardHeader, CardTitle } from "@smthrs/ui"
import "@smthrs/ui/design.css"

const preview = <div className="sm-paper sm-grid" data-theme="light">
  <Card>
    <CardHeader><CardTitle>Checks</CardTitle></CardHeader>
    <CardContent><Button variant="outline">Inspect</Button></CardContent>
  </Card>
</div>
```

## VibeLang and static docs

```vibe
import { renderPaper } from "@smthrs/ui/effect/server"
import { badge } from "@smthrs/ui/effect"

export effect function example() {
  return try renderPaper(h => badge(h, "Reused", "success"))
}
```

The server entry requires VibeLang. It returns static HTML inside
`<main class="sm-paper sm-grid">`. Include the stylesheet in the host document.
The pure builders and token entry work without a VibeLang loader. External
docs can vendor the exported pair at a pinned revision, link paper.css and read
paper.json's light, dark and common maps. Each key maps to `--sm-<key>`.

Edit `src/design/tokens.ts` or `design/source.css`, then run `pnpm design:build`.
Tailwind compiles only the applied utilities. The checked-in CSS needs no
consumer build plugin. Check with `pnpm design:check`,
`vibelang -p design/tsconfig.json --noEmit` and
`node --import vibelang/register --test design/paper.test.mjs`.
The CI playground has examples at `#paper`, `#buttons`, `#badges` and
`#paper-tokens`. Run `node --test packages/ci/scripts/playground.browser.mjs`
from the repository root.
