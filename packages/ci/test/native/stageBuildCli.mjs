/**
 * Build the real release fast path once for this suite. A checkout always runs
 * source, so stage the launcher outside it without reading or writing dist.
 * Leave the fallback entries absent so a broken bundle fails the test.
 */
import { copyFileSync, cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { buildFastBundle } from "../../../smithers/scripts/build-bundle.mjs"

const source = fileURLToPath(new URL("../../../smithers/", import.meta.url))
const destination = join(process.argv[2], "cli")
const internal = join(destination, "dist/esm/internal")
mkdirSync(internal, { recursive: true })
cpSync(join(source, "bin"), join(destination, "bin"), { recursive: true })
copyFileSync(join(source, "package.json"), join(destination, "package.json"))
symlinkSync(join(source, "node_modules"), join(destination, "node_modules"), "dir")
// The launcher checks the installed version floor before selecting the bundle.
const version = readFileSync(join(source, "src/internal/NodeVersion.ts"), "utf8")
writeFileSync(join(internal, "NodeVersion.js"), stripTypeScriptTypes(version))
await buildFastBundle({ outdir: join(destination, "dist/bundle-build"), logLevel: "silent" })
