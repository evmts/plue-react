# Smithers CI public site

Effect UI renders the landing page and public CI docs at build time.
The only browser script copies prompts. Edit the view and assets in
`packages/ci/scripts/site` or the Markdown in `packages/ci/docs`.

Run from the repository root with workspace dependencies installed.

```sh
node packages/ci/scripts/site/build.mjs
node --test packages/ci/scripts/splash.browser.mjs apps/site/scripts/deployment.test.mjs
```

The build refreshes the checked-in `packages/ci/docs/splash/index.html` and
writes the static Worker assets to `apps/ci-site/dist`. The tests need
Playwright Chromium or a local browser set via `CHROMIUM_EXECUTABLE_PATH`.
Release from a clean checkout to avoid stale assets.

Use an authenticated Alchemy environment. Select a stage and review the plan
before deploying. By default the Worker uses workers.dev. Set
`CI_SITE_WORKER_NAME` for a distinct preview and leave `CI_SITE_DOMAIN`
unset until the existing hostname and routes are ready to migrate.
The build generates `/llms.txt` from the public pages and renders
`/blog/launch` from `docs/blog/smithers-ci-launch.md`. The legacy path
`/benchmarks` redirects to the benchmark reference.

```sh
cd apps/ci-site
../bug-worker/node_modules/.bin/alchemy deploy --dry-run --stage "${ALCHEMY_STAGE:?set ALCHEMY_STAGE}"
../bug-worker/node_modules/.bin/alchemy deploy --stage "${ALCHEMY_STAGE:?set ALCHEMY_STAGE}"
```
