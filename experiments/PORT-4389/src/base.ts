/**
 * Loads the original implementation from a checkout, never a copy of it.
 *
 * `SMITHERS_BASE` names the repository root. It defaults to the checkout this
 * experiment sits in.
 */

import { createRequire } from "node:module"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const base = process.env.SMITHERS_BASE ?? fileURLToPath(new URL("../../..", import.meta.url))
const registry = join(base, "packages", "smithers", "agent", "registry")
const require = createRequire(join(registry, "package.json"))
const installed = (specifier: string) => import(pathToFileURL(require.resolve(specifier)).href)
const source = (file: string) => import(pathToFileURL(join(registry, "src", file)).href)

export const { Effect, Exit, FileSystem, Layer, Option, Path, PlatformError } = await installed("effect")
export const Registry = await source("Registry.ts")
export const Descriptor = await source("Descriptor.ts")
export const Executable = await source("Executable.ts")
export const ExecutionSnapshot = await source("ExecutionSnapshot.ts")
export const { digest } = await installed("@smthrs/core/Digest")
/** Where a test project finds `effect`, `@smthrs/flow` and `@smthrs/plan`. */
export const registryModules = join(registry, "node_modules")

const [crypto, fileSystem, path] = await Promise.all(
  ["NodeCrypto", "NodeFileSystem", "NodePath"].map((name) => installed(`@effect/platform-node/${name}`))
)
export const platform = Layer.mergeAll(crypto.layer, fileSystem.layer, path.layer)
