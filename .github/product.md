# Product checks

Keep native CI. Add this caller in a companion repository, replacing `FULL_SHA` with the reviewed 40-character Smithers commit.

```yaml
on: [pull_request, push]
permissions:
  contents: read
jobs:
  product:
    uses: smithersai/smithers/.github/workflows/product.yml@FULL_SHA
```

Run `ruby .github/product_test.rb` from Smithers. Append local companion checkout paths to check their READMEs and native workflows. The workflow compares newly added browser files with the PR base or previous main commit. Existing files stay eligible for maintenance.

Follow the [README drift checks](../docs/architecture/ecosystem.md#drift-test-specification) for link targets, heading and example history, live routes and the separate `node --test apps/bazel-site/links.test.mjs` pin check.

Smithers and VibeLang check newly added browser views for React imports and JSX, including JSX without an explicit import. Existing Vocs adapters, terminal views, host integrations, tests and examples remain eligible for maintenance. The comparison uses the PR base, the pre-push tip or the default branch merge base on a new branch. Both repositories fetch full history before checkout credentials are removed.

VibeLang’s docs prebuild must compile the comparison view with the local VibeLang compiler and test the Effect UI buttons. Pass a VibeLang checkout to the Ruby suite to exercise the compiler and control regression cases.

The workflow checks Paper against the pinned Smithers revision. To reproduce locally, run these commands from the respective repository roots with `SMITHERS` pointing to that revision. Only VibeLang requires `--check`.

```sh
node site/scripts/sync-paper.mjs "$SMITHERS" --check  # vibelang
node docs/sync-paper.mjs "$SMITHERS"                  # claude-p
node site/sync-paper.mjs "$SMITHERS"                  # dangerouslyusebrowser
node docs/splash/sync-paper.mjs "$SMITHERS"           # smithers-comments
```
