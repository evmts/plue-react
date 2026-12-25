/** Runs the package's suites on the negative control in `test/PathBased.ts`. */
import * as PathBased from "../test/PathBased.ts"
// @ts-expect-error resolved by vitest.config.ts to the package's real module
import * as Real from "port-4417:real"

// @ts-expect-error resolved by vitest.config.ts to the package's real module
export * from "port-4417:real"

export const layer = PathBased.over(Real.layer)

export const layerWith = (options: { readonly limits?: object }) =>
  Object.keys(options).length === 0 ? layer : Real.layerWith(options)
