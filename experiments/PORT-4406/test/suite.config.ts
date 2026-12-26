/**
 * Runs the journal package's own suite, unmodified, against the packed journal:
 *
 * `node node_modules/vitest/vitest.mjs run --config experiments/PORT-4406/test/suite.config.ts`
 *
 * With `PACK_EAGERLY=1` every run is packed before every call. Tests that read the live table or count statements
 * then fail by design, so that mode is for reading, not for passing.
 */

import { fileURLToPath } from "node:url"
import { mergeConfig } from "vitest/config"
import suite from "../../../packages/smithers/flows/journal/vitest.config.ts"

const journal = fileURLToPath(new URL("../../../packages/smithers/flows/journal/", import.meta.url))

export default mergeConfig(suite, {
  root: journal,
  plugins: [{
    name: "packed-journal",
    enforce: "pre" as const,
    resolveId: (source: string, importer: string | undefined) =>
      source.endsWith("/SqlJournal.ts") && importer?.startsWith(journal)
        ? fileURLToPath(new URL("./suite-journal.ts", import.meta.url))
        : undefined
  }],
  test: { coverage: { enabled: false } }
})
