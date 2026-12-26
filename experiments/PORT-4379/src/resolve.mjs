/**
 * Lets this experiment run with no install of its own: `effect` and the two
 * QuickJS packages resolve to the copies `@smthrs/chain` already pins, so the
 * original and the candidate run on the same interpreter build.
 */
import { registerHooks } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = process.env.SMITHERS_ROOT ?? fileURLToPath(new URL("../../../", import.meta.url))
const chain = pathToFileURL(`${root.replace(/\/$/, "")}/packages/smithers/agent/chain/`)
const shared = /^(effect|quickjs-emscripten-core|@jitl\/quickjs-singlefile-browser-release-sync)(\/|$)/

registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier.startsWith("chain:")) return next(new URL(`src/${specifier.slice(6)}.ts`, chain).href, context)
    const ours = !context.parentURL?.includes("/node_modules/")
    return next(
      specifier,
      ours && shared.test(specifier) ? { ...context, parentURL: new URL("package.json", chain).href } : context
    )
  }
})
