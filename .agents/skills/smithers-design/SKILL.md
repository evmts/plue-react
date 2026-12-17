---
name: smithers-design
description: Design, restyle or review Smithers pages, product UI, diagrams and brand assets in this repository. Use for visual polish, responsive layout, typography, logos and brand consistency, including the Smithers CI homepage.
---

# Smithers design

Open the current page and its source together. Identify the mark, type, colors and layout
the user wants to keep. When an open tab and a fresh build differ, compare both before
changing anything. Use outside references for the specific qualities requested, such as
spacing or hierarchy. Keep the Smithers identity unless the user asks to change it.

## Use the original artwork

The files in `.agents/skills/smithers-design/assets/` link to the maintained sources in this checkout.
If the checkout lacks symlinks, use [the CI mark](../../../packages/ci/scripts/site/mark.svg)
and the [site icons](../../../apps/site/public/) directly.

- For a full name, use the six-line [Smithers wordmark](../../../packages/smithers/ui/src/wordmark/Wordmark.tsx).
  React views import `Wordmark` from `@smthrs/ui`. For text, use `WORDMARK.join("\n")` in a
  monospace `pre` with whitespace preserved. Keep all six lines together.
- For static HTML, inline [wordmark.svg](assets/wordmark.svg) with its original viewBox,
  `fill: currentColor` and proportional height. The SVG is decorative. Name the enclosing
  link or heading once. See the CI header in [build.mjs](../../../packages/ci/scripts/site/build.mjs)
  for the divider and product suffix.
- For a small square, use the [theme-aware favicon](assets/favicon.svg) or
  [PNG icon](assets/icon.png). Keep the block S and its line details. Avoid substituting
  a typeset name, stock letter icon or a new geometric logo.
- Use the product asset path in shipped code. The skill directory is for authoring.

## Match the surface

| Surface | Source and visual cues |
| --- | --- |
| Smithers CI | [Homepage CSS](../../../packages/ci/scripts/site/home.css) and [demo](../../../packages/ci/scripts/site/circuit.svg). Geist for text, Geist Mono for files and code. Hairline grid, neutral ground, italic speed cue and green for reuse. Keep selected inputs and their paths legible in both schemes. Reuse the [font loader](../../../packages/ci/scripts/site/shell.mjs) with its [license](../../../packages/ci/scripts/site/fonts/OFL.txt). |
| CI documentation | [Shared styles](../../../packages/ci/scripts/site/style.css) and [guide](../../../packages/ci/scripts/site/guide.css). Keep the reading column and existing chart keys. Use the linked diagrams and benchmark details to explain claims. |
| smithers.sh | [Landing page](../../../apps/site/src/pages/index.astro) pairs the wordmark with Paper colors. Its local overrides sit above the [site defaults](../../../apps/site/src/styles/site.css). Reuse the UI and mono font variables. |
| Product UI | Use existing `@smthrs/ui` components, [semantic tokens](../../../packages/smithers/ui/ui-css/src/tokens.ts) and [shared geometry](../../../packages/smithers/ui/ui-styleguide/src/themeTokens.ts). The spacing scale steps by 4px. Controls start at 6px corners and cards at 10px. Follow the surrounding component. |
| Smithers Factory | Keep the [stacked sheets and punched cards](../../../apps/factory-site/plates.mjs) with the [Factory palette and Newsreader](../../../apps/factory-site/factory.css). These belong to Factory. |

## Polish without changing the message

For a styling request, preserve copy, data, link targets, prompts, accessible names and
interactions. Fix awkward wrapping with measure, gaps and breakpoints. Align edges across
sections, leave space around focus rings, and keep the inside radius smaller than the
outside radius. Compare short and long states of interactive examples. A selection
should change the result without moving the next section.

When writing is requested, use the product's own terms and describe the action and result.
For CI, distinguish a predicted pass from the result of required checks. Keep measured
claims tied to their sample and source. Preserve the user's chosen headlines.

Check narrow and wide screens, both color schemes and keyboard navigation. Inspect the
actual result alongside the original at the same width. For CI, follow the
[site build and browser tests](../../../apps/ci-site/README.md) and regenerate the checked-in
splash page. For CSS-only work, compare the generated HTML outside the style block.
