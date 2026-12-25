/**
 * Negative control: an executor that answers the same requests with ordinary
 * path-based Node calls. It follows links and opens hard links and FIFOs, so
 * every suite here must reject it. One that does not proves nothing about the
 * in-process executor either.
 */
import * as KernelFileSystem from "@smthrs/kernel/FileSystem"
import { NodeHost } from "@smthrs/platform-node"
import { Effect, FileSystem, Layer } from "effect"

export const over = <E>(base: Layer.Layer<FileSystem.FileSystem, E>): Layer.Layer<FileSystem.FileSystem, E> => Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function*() {
    const host = yield* FileSystem.FileSystem
    const raw = yield* Effect.provide(FileSystem.FileSystem, NodeHost.NodeFileSystem.layer)
    const atomic = (host as KernelFileSystem.AtomicHostFileSystem)[KernelFileSystem.AtomicFileSystemTypeId]
    const execute = (request: KernelFileSystem.AtomicRequest): Effect.Effect<unknown, unknown> => {
      switch (request.operation) {
        case "readFile":
          return raw.readFile(request.path)
        case "readFileString":
          return raw.readFileString(request.path, request.encoding)
        case "stat":
          return raw.stat(request.path)
        case "exists":
          return raw.exists(request.path)
        case "readDirectory":
          return raw.readDirectory(request.path, request.options)
        case "writeFileString":
          return raw.writeFileString(request.path, request.data, request.options)
        case "rename":
          return raw.rename(request.from, request.to)
        default:
          return atomic.execute(request)
      }
    }
    return KernelFileSystem.withAtomicFileSystem({ ...host }, {
      ...atomic,
      execute: execute as KernelFileSystem.AtomicFileSystem["execute"]
    })
  })
).pipe(Layer.provide(base))
