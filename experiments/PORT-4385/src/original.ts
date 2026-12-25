/**
 * Loads the original `@smthrs/memory` from a Smithers checkout, unmodified.
 *
 * The checkout is `SMITHERS_BASE`, or the repository this folder sits in. It is
 * only read: `.vibe` modules load through the repository's own Node hook.
 */
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const memory = (root: string) => join(root, "packages/smithers/agent/memory")

/** The Smithers checkout the original is read from. */
export const base = (): string => {
  const root = resolve(process.env.SMITHERS_BASE ?? join(here, "../../.."))
  if (!existsSync(join(memory(root), "package.json"))) {
    throw new Error(`No @smthrs/memory below ${root}. Set SMITHERS_BASE to an installed Smithers checkout.`)
  }
  return root
}

const load = async () => {
  const root = base()
  const require = createRequire(join(memory(root), "package.json"))
  await import(pathToFileURL(join(root, "node_modules/vibelang/register.mjs")).href)
  const own = (name: string) => import(pathToFileURL(join(memory(root), "src", `${name}.ts`)).href)
  const dependency = (name: string) => import(pathToFileURL(require.resolve(name)).href)
  const [Bank, Flows, MemoryError, MemoryStore, Recall, RecallFts, RecallKeyword, WithMemory] = await Promise.all(
    ["Bank", "Flows", "MemoryError", "MemoryStore", "Recall", "RecallFts", "RecallKeyword", "WithMemory"].map(own)
  )
  const [effect, Digest, SecureRandom, SqlClient, DurableWriter, NodeDatabase] = await Promise.all([
    "effect",
    "effect/crypto/Digest",
    "effect/crypto/SecureRandom",
    "effect/sql/SqlClient",
    "@smthrs/database/DurableWriter",
    "@smthrs/database/node/NodeDatabase"
  ].map(dependency))
  return {
    Bank,
    Flows,
    MemoryError,
    MemoryStore,
    Recall,
    RecallFts,
    RecallKeyword,
    WithMemory,
    effect,
    Digest,
    SecureRandom,
    SqlClient,
    DurableWriter,
    NodeDatabase
  }
}

let loaded: ReturnType<typeof load> | undefined

export const original = {
  /** The original modules and the exact Effect runtime they use. */
  load: () => (loaded ??= load()),
  /** The TypeScript compiler the checkout already installs. */
  typescript: (): any => createRequire(join(memory(base()), "package.json"))("typescript")
}

/** The authoritative store over one SQLite file, wired as the package's own durability test wires it. */
export const storeLayer = async (filename: string) => {
  const { Digest, DurableWriter, MemoryStore, NodeDatabase, SecureRandom, effect } = await original.load()
  const { Effect, Layer } = effect
  const hash = (algorithm: { readonly name: string }, data: Uint8Array) =>
    createHash(algorithm.name.replaceAll("-", "")).update(data)
  const crypto = Layer.merge(
    Layer.succeed(Digest.Digest)(Digest.Digest.of({
      digest: (algorithm: any, data: any) => Effect.succeed(new Uint8Array(hash(algorithm, data).digest())),
      digestHex: (algorithm: any, data: any) => Effect.succeed(hash(algorithm, data).digest("hex"))
    })),
    SecureRandom.layerWebCrypto
  )
  const database = Layer.provideMerge(DurableWriter.layer(), NodeDatabase.layer({ filename }))
  return Layer.provideMerge(MemoryStore.layer, Layer.merge(database, crypto))
}
