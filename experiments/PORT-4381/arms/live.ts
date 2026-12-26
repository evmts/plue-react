/** The candidate, behind the same surface. */
import { LiveCatalog } from "../src/live.ts"
import { fetchFrom } from "../src/serve.ts"
import { type Arm, type ArmOptions, invoker } from "./arm.ts"

export const open = async ({ indexFile, root }: ArmOptions): Promise<Arm & { readonly catalog: LiveCatalog }> => {
  const catalog = new LiveCatalog({ root, invoker, indexFile })
  return { catalog, fetch: fetchFrom(catalog), close: async () => catalog.save() }
}
