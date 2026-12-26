/** `node --import` this to run any script with `CheapBrands.mjs` in the shipped module's place. */
import { registerHooks } from "node:module"

const replacement = new URL("./CheapBrands.mjs", import.meta.url).href

registerHooks({
  resolve(specifier, context, next) {
    return specifier.endsWith("/nativeBrand.js") && context.parentURL?.includes("/@smthrs/canonical/")
      ? { url: replacement, format: "module", shortCircuit: true }
      : next(specifier, context)
  }
})
