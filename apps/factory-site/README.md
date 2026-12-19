# Smithers Factory

The page shows how to build software from editable prompts. Its diagram compares
[recorded Apron authoring runs](https://github.com/smithersai/apron-client-factory/blob/c5ea0859e6a79747bf8cd3bc4fbcc0657829b8d1/factory/authoring.json).
Selecting a change reads the bundled comparison. Only the local terminal example
builds an app, using the verified Swift records available today.

Select a step to see its direct inputs and its output. The source link points
to the matching ApronFactory.vibe revision. The opening copy button shares
the same skill instructions as the starter section.

Each punched card in `plates.mjs` represents one recorded file. The run data
in `build.mjs` drives the highlighting and the text equivalent. The static page
shares the Effect UI renderer, copy helper and Geist type with other Smithers sites.
The reading face is Newsreader from `@fontsource-variable/newsreader` 5.3.1
(Latin, optical size and weight). Both OFL licenses ship in the HTML.

From a clean checkout with workspace
dependencies, Node 24, Bun 1.4 and Playwright Chromium installed, run

```sh
node apps/factory-site/build.mjs
node --test apps/factory-site/site.test.mjs packages/ci/scripts/splash.browser.mjs apps/site/scripts/deployment.test.mjs
python3 -m http.server 5149 --bind 127.0.0.1 --directory apps/factory-site/dist
```

Set `CHROMIUM_EXECUTABLE_PATH` to use an existing browser. The static page embeds
all required assets so the illustration, comparison and guide work without scripts.

The `#docs` view builds from [the Factory guide](../site/docs/app/pages/factory.md).
Edit that Markdown once and run `pnpm docs:sync` for the main docs site. The
Factory build renders it with Bun at build time and embeds the diagram inline.

## Routing

The app owns the domain and its dashboard. This separate static Worker receives
only the exact root of `factory.<zone>/`. Leave `FACTORY_SITE_ZONE` unset to plan
without a route. Set it to the parent zone to serve the page. Never use a wildcard
or claim the custom domain. The Worker has no workers.dev endpoint.

Use an authenticated Alchemy profile and the same shared state and stage for every
rollout. Review any pre-existing Worker and its routes before adopting it. Only
the static Worker should change. Verify the root and dashboard independently.

```sh
cd apps/factory-site
../bug-worker/node_modules/.bin/alchemy deploy --dry-run --stage "${ALCHEMY_STAGE:?set ALCHEMY_STAGE}"
../bug-worker/node_modules/.bin/alchemy deploy --stage "${ALCHEMY_STAGE:?set ALCHEMY_STAGE}"
```
