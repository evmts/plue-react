import { type AgentAction, StandardFlows } from "@smthrs/agent"
import { Descriptor } from "@smthrs/registry"
import * as ByteSize from "effect/ByteSize"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as PlatformError from "effect/PlatformError"

/** The demo's whole file system: these strings, in memory. */
export const files: Readonly<Record<string, string>> = {
  "notes/launch.md": "# Launch\n\nDay: Thursday\nOwner: Priya\n",
  "config/server.jsonc": "{\n  \"host\": \"0.0.0.0\",\n  \"port\": 8443\n}\n"
}

const encoder = new TextEncoder()

const missing = (method: string, path: string) =>
  Effect.fail(PlatformError.systemError({ _tag: "NotFound", module: "FileSystem", method, pathOrDescriptor: path }))

const info = (type: FileSystem.File.Type, size: number): FileSystem.File.Info => ({
  type,
  size: ByteSize.bytes(size),
  mode: 0o444,
  dev: 0n,
  mtime: Option.none(),
  atime: Option.none(),
  birthtime: Option.none(),
  ino: Option.none(),
  nlink: Option.none(),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  blksize: Option.none(),
  blocks: Option.none()
})

/** Reads of {@link files}, by their exact paths. Every other operation keeps the no-op service's refusal. */
const memory = FileSystem.makeNoop({
  stat: (path) => {
    const text = files[path]
    if (text !== undefined) return Effect.succeed(info("File", encoder.encode(text).length))
    return under(path).length > 0 ? Effect.succeed(info("Directory", 0)) : missing("stat", path)
  },
  readFile: (path) => {
    const text = files[path]
    return text === undefined ? missing("readFile", path) : Effect.succeed(encoder.encode(text))
  },
  readDirectory: (path) => {
    const names = under(path)
    return names.length > 0 ? Effect.succeed(names) : missing("readDirectory", path)
  }
})

/** The names directly under `directory`. */
const under = (directory: string): Array<string> => {
  const prefix = directory === "." ? "" : `${directory}/`
  const inside = Object.keys(files).filter((path) => path.startsWith(prefix))
  return [...new Set(inside.map((path) => path.slice(prefix.length).split("/")[0]!))]
}

const services = Context.make(FileSystem.FileSystem, memory).pipe(
  Context.add(Path.Path, Effect.runSync(Effect.provide(Path.Path, Path.layer)))
)

type Source = NonNullable<AgentAction.Host["flows"]>[number]

/**
 * The agent's own `ls` and `read`, over {@link files}.
 *
 * As declared they need `fs:read:/**`, the host's files. Here they read nothing
 * outside this module, so they need no capability and the run is granted none.
 */
export const tools: Source = {
  name: "demo/files",
  bindings: () =>
    StandardFlows.filesystem(services, undefined, { mutations: false }).bindings().pipe(
      Effect.map((bindings) =>
        bindings.filter(({ descriptor }) => descriptor.name === "ls" || descriptor.name === "read").map((binding) => ({
          ...binding,
          descriptor: new Descriptor.FlowDescriptor({ ...binding.descriptor, capabilities: [] })
        }))
      )
    )
}
