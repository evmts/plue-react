/**
 * Scope-local loading of the optional VibeLang bundler plugin.
 * @since 0.1.0
 */

import * as Context from "effect/Context"

/**
 * The esbuild plugin module `vibelang-unplugin/esbuild` exports.
 * @private
 * @since 0.1.0
 */
export interface VibeBundlerModule {
  readonly default: () => unknown
}

// A variable specifier keeps the optional peer out of every static module graph.
const specifier = "vibelang-unplugin/esbuild"

/**
 * Loads the installed `vibelang-unplugin` by default. It is an optional peer,
 * so the load rejects in a project that bundles no `.vibe` source and never
 * installed it; fault tests provide a loader that rejects the same way.
 * @private
 * @since 0.1.0
 */
export const Loader = Context.Reference<() => Promise<VibeBundlerModule>>(
  "@smthrs/platform-node/VibeBundler/Loader",
  { defaultValue: () => () => import(specifier) }
)

/**
 * The plugin a bundle uses when `vibelang-unplugin` cannot be loaded: every
 * TypeScript and JavaScript module bundles as usual, and the first `.vibe`
 * module is refused with the install command that fixes it.
 * @private
 * @since 0.1.0
 */
export const missing = (cause: unknown) => ({
  name: "smthrs-vibelang-missing",
  setup: (build: {
    readonly onLoad: (
      options: { readonly filter: RegExp },
      callback: (args: { readonly path: string }) => { errors: Array<{ text: string }> }
    ) => void
  }): void => {
    build.onLoad({ filter: /\.vibe$/ }, (args) => ({
      errors: [{
        text: `${args.path} is VibeLang source, and the optional peer vibelang-unplugin could not be loaded ` +
          `(${
            String(cause)
          }). With Effect 4.1.1 run npm install vibelang-unplugin@0.0.13 vibelang@0.0.13 vibelang-runtime@0.0.13. ` +
          `With Effect 4.2.1 run npm install vibelang-unplugin@0.0.16 vibelang@0.0.16 vibelang-runtime@0.0.16.`
      }]
    }))
  }
})
