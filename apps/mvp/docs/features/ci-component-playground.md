# Smithers CI design system and component playground

[Build the CI site](../../../ci-site/README.md) and open
`apps/ci-site/dist/playground.html` in a browser. The guide footer also links
to `/playground`. Search with `/`, compare states and switch between phone
and full width. The link button preserves the component, state, theme and
width. Editable field labels stay local. Select a token to copy its CSS
variable or use the source link to find the renderer.

## Inspect a check’s inputs

Select a check on the run graph and choose **Files**. Expand a folder or
search for a path, then select a file to see the declaring target. Turn on
**Include dependencies** to follow prerequisite targets. A shared path
appears once with each of its declarations.

The playground includes a sample index. On a live run, open the matching
checkout’s `.smithers/target-index.json` in the Files tab. The browser reads
it locally and clears it when the run changes. The journal carries no file
paths. Check that the index comes from the revision you want to inspect.
Patterns and exclusions describe declared inputs. Actual reads can differ.
Recorded views can supply expanded paths from the matching Git tree.

## What the UI review changed

| Finding | Where to make the next change |
| --- | --- |
| The site, Worker responses, run viewer and offline replay report defined separate palettes. Status colors and keyboard focus could drift between them. | [Theme.ts](../../../../packages/ci/src/report/Theme.ts) defines scoped light and dark colors, typography, spacing, radii, focus and target size. Keep it free of browser and asset imports so reports still work offline. |
| The homepage and forms repeated control styles and markup. | Use [controls.mjs](../../../../packages/ci/scripts/site/controls.mjs) and [controls.css](../../../../packages/ci/scripts/site/controls.css) for fields and actions. Compose site sections in [components.mjs](../../../../packages/ci/scripts/site/components.mjs). |
| Shared page styles mixed layout, diagrams, forms and benchmarks. A guide could load rules for components it never rendered. | [shell.mjs](../../../../packages/ci/scripts/site/shell.mjs) assembles style layers for each surface. Keep chart geometry, diagram motion and run board layout with their respective components. |

## Adding a preview

Add a record to `catalog` in [playground.mjs](../../../../packages/ci/scripts/site/playground.mjs).
Give it a stable ID, a usage example and a source path. Pass the production
view and its style layer. Use variants for meaningful states such as a
blocked run or an unavailable status check. The iframe isolates styles and
lets media queries respond to the preview width.

The run viewer uses its browser test stream. The replay report and status
page render sample data through their production renderers. Keep fixtures
deterministic and local. The playground intercepts form submissions and
does not poll a live run. It stays out of the sitemap and agent prompt.

Run `node --test packages/ci/scripts/playground.browser.mjs` from the
repository root. It checks the catalog at 320 pixels in both color schemes,
keyboard navigation, copy actions, state restoration and offline behavior.
Add a targeted interaction check for each new behavior.
