/**
 * Request lifetimes shared by Code Storage and smart HTTP.
 *
 * @since 0.2.0
 */

import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"

/**
 * Abort the transport at scope close. Also cancel an unread Web body directly,
 * since an injected fetch can return a stream independent of the abort signal.
 *
 * @private
 * @since 0.2.0
 */
export const execute = (client: HttpClient.HttpClient, request: HttpClientRequest.HttpClientRequest) =>
  HttpClient.withScope(client).execute(request).pipe(
    Effect.tap((response) =>
      Effect.addFinalizer(() =>
        Effect.sync(() => {
          const web = Option.getOrUndefined(HttpClientResponse.toWeb(response))
          if (web?.body && !web.bodyUsed) {
            // Cancellation starts synchronously. A slow or failed underlying cleanup must not replace the result.
            void web.body.cancel().catch(() => undefined)
          }
        })
      )
    )
  )

/**
 * Transfer a successful exchange's scope to the returned body. Refused
 * responses and interrupted acquisitions release it before returning.
 *
 * @private
 * @since 0.2.0
 */
export const openStream = <E>(exchange: Effect.Effect<HttpClientResponse.HttpClientResponse, E, Scope.Scope>) =>
  Effect.gen(function*() {
    const scope = yield* Scope.make()
    return yield* exchange.pipe(
      Scope.provide(scope),
      Effect.map((response) => ({
        headers: response.headers,
        status: response.status,
        stream: response.stream.pipe(Stream.onExit((exit) => Scope.close(scope, exit)))
      })),
      Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void))
    )
  })
