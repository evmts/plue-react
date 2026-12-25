/**
 * Puts the in-process filesystem under a real durable runtime. `NativeRuntime`
 * takes its host as two functions, so no package has to change: this replaces
 * the filesystem that actions receive and leaves every other service alone,
 * process containment, `jj` and HTTP included.
 */

import type { NodeHost } from "@smthrs/platform-node"
import { Layer } from "effect"
import * as InProcess from "./InProcessFileSystem.ts"

type Host = Pick<typeof NodeHost, "layerAt" | "layerContainedAt">

export const bind = (host: Host): Host => ({
  layerAt: host.layerAt,
  // The last layer wins. A workspace root that cannot be opened stops the
  // runtime from starting; there is no useful run without it.
  layerContainedAt: (root, options) =>
    Layer.mergeAll(host.layerContainedAt(root, options), Layer.orDie(InProcess.layerAt(root)))
})
