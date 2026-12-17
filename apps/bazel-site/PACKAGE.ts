/**
 * Bazel-audience explainer site (`bazel.smithers.sh`).
 *
 * The page is one static file, `site/index.html`, served by the `bazel-site`
 * Worker (`alchemy.run.ts`). `links` verifies every local asset, in-page
 * anchor, repository path, and API doc target linked from the page.
 */
import { Smithers } from "@smthrs/targets"
import { Package as sitePackage } from "../site/PACKAGE.ts"

/**
 * Every link, asset, meta tag, and anchor on bazel.smithers.sh resolves cleanly.
 *
 * @since 1.0.0
 * @category test
 */
const links = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//apps/bazel-site/links.test.mjs")]),
  srcs: [
    Smithers.glob("//apps/bazel-site/site/**"),
    Smithers.file("//packages/smithers/build/README.md"),
    Smithers.file("//packages/smithers/build/docs/README.md"),
    Smithers.file("//packages/smithers/build/docs/about/what-is-smithers-build.md")
  ]
}).provide(sitePackage.apiReferenceSources)

export const Package = Smithers.Package({ targets: { links } })
