/** Cloudflare workers receive the compiled module from the bundler.
 * @since 1.0.0-rc.24
 */

import { Effect, Layer } from "effect"
import * as Sandbox from "./Sandbox.ts"
import * as ZembedSandbox from "./ZembedSandbox.ts"

/**
 * Provide the zembed image bundled by the Worker toolchain.
 * @category layers
 * @since 1.0.0-rc.24
 */
export const layer = Layer.effect(Sandbox.Sandbox)(
  Effect.tryPromise({
    try: () => import("#zembed.wasm"),
    catch: (cause) =>
      new Sandbox.SandboxError({ code: "unavailable", message: "Could not load the zembed module", cause })
  }).pipe(Effect.flatMap((asset) => ZembedSandbox.makeWithModule(asset.default)))
)
