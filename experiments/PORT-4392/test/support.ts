import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { effect, type Effect as Fx, Grep, platform, Search, type SearchService, type Services } from "../src/base.ts"

const { Effect } = effect

export const services = await Effect.runPromise(
  (Effect.context() as Fx<Services, never, never>).pipe(Effect.provide(platform.NodeServices.layer)) as Fx<Services>
)

/** A fresh directory. Tests leave it to the system's own temporary-file cleanup. */
export const scratch = (name: string): string => mkdtempSync(join(tmpdir(), `port-4392-${name}-`))

export const write = (root: string, files: Readonly<Record<string, string | Uint8Array>>): void => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

/** One `grep` call as the flow makes it, answered by `search`. A refusal is an answer too. */
export const grep = (search: SearchService, input: Parameters<typeof Grep.run>[0]) =>
  Effect.runPromise(
    Grep.run(input).pipe(
      Effect.provideService(Search.Search, search),
      Effect.match({ onSuccess: (value) => value, onFailure: (error) => ({ refused: error.code }) })
    )
  )

/** Deterministic random numbers, so a failure names its seed. */
export const random = (seed: number): () => number => {
  let block = Buffer.alloc(0)
  let at = 0
  let round = 0
  return () => {
    if (at === block.length) {
      block = createHash("sha512").update(`${seed}:${round++}`).digest()
      at = 0
    }
    at += 4
    return block.readUInt32LE(at - 4) / 4_294_967_296
  }
}

export const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 80))
