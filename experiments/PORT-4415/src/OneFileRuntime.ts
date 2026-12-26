/**
 * The durable flow runtime for a single-file Bun application.
 *
 * The same `NativeRuntime` the published `BunRuntime` binds, with the same
 * SQLite driver and store layout, so a run moves freely between this host, the
 * published Bun host and the published Node host.
 */
import * as Runtime from "@smthrs/flows/Runtime"
import { BunHost } from "@smthrs/platform-bun"
import { NativeRuntime, NodeRuntime } from "@smthrs/platform-node"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as OneFileHost from "./OneFileHost.ts"

const runtime = NativeRuntime.make({
  name: "OneFileRuntime",
  database: (filename) =>
    NodeRuntime.publishFreshDatabase(
      filename,
      (file) =>
        Layer.unwrap(
          Effect.map(
            Effect.promise(() => import("@smthrs/database/bun/BunDatabase")),
            (Database) => Database.layer({ filename: file })
          )
        ),
      Runtime.storage
    ),
  host: OneFileHost,
  crypto: BunHost.BunCrypto.layer
})

export const { layer, layerHost, make, storage } = runtime
