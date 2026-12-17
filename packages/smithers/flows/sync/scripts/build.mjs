import { writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { buildLibrary } from "../../../../repo-targets/scripts/build-library.mjs"

const root = new URL("../", import.meta.url)
// Node 22.19+ and Bun can require this synchronous ESM leaf. Compiling it
// twice loads both Yjs entry points, which have incompatible constructors.
await buildLibrary(fileURLToPath(root), { esmOnly: ["SharedText.ts"] })
writeFileSync(new URL("dist/cjs/SharedText.js", root), 'module.exports = require("../esm/SharedText.js")\n')
