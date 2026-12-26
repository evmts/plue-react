// The two seams to the package under study, both its real source: today's client, and today's credential-adding git
// proxy, which carries the snapshot's fetches unchanged.
import { generateKeyPairSync } from "node:crypto"
import * as Effect from "effect/Effect"
import { FetchHttpClient, HttpServerRequest, HttpServerResponse } from "effect/http"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Redacted from "effect/Redacted"
import { CodeStorage, GitProxy } from "../../../packages/effect-code-storage/src/index.ts"
import type { Remote } from "../src/snapshot.ts"

export const REPO = "github/acme/widgets"

export const connect = async (origin: string) => {
  // A throwaway key for the local stand-in, which only checks that a token is present.
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const key = Redacted.make(privateKey.export({ type: "pkcs8", format: "pem" }).toString())
  const layer = Layer.provideMerge(
    CodeStorage.CodeStorage.layer({ org: "acme", key, apiUrl: origin, gitUrl: origin }),
    Layer.mergeAll(FetchHttpClient.layer, Logger.layer([]))
  )
  const client = await Effect.runPromise(
    Effect.gen(function*() {
      return yield* CodeStorage.CodeStorage
    }).pipe(Effect.provide(layer))
  )

  /** What a host route would do with one request from the browser; `branch` confines it to that branch. */
  const proxy = (request: Request, branch?: string): Promise<Response> =>
    Effect.runPromise(
      Effect.gen(function*() {
        const upstream = yield* client.gitRemote(REPO)
        const answer = yield* GitProxy.uploadPack(HttpServerRequest.fromWeb(request), upstream, branch)
        return HttpServerResponse.toWeb(answer)
      }).pipe(Effect.provide(layer))
    )
  const remote: Remote = {
    url: "http://forge.test/repo",
    fetch: (url, init) => proxy(new Request(url, init))
  }
  return { client, proxy, remote }
}
