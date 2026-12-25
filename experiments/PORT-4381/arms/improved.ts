/**
 * The best improvement found on the current stack: the shipped scanner, router, schema bridge and Incur surface, made
 * fresh from outside through their public APIs. No shipped file is changed.
 *
 * - Every request compares the same stamps the candidate does, so an unchanged tree is served by a CLI already built.
 * - `FileRouter.scan` accepts a `Discovery` service. The one given here rescans only the top-level directories a change
 *   touched, by showing the shipped discovery a root that lists only those, and keeps the rest.
 * - A route's source may be a `file:` URL, so each route names the digest of its entry and closure, and a resolve hook
 *   passes that version on to relative imports. An edited helper is therefore loaded again.
 * - A call builds a CLI of the one flow it names, so its cost does not grow with the tree. A listing builds one of all.
 * - Modules are imported together before the CLI projects them one by one, and stamps are compared again afterwards. A
 *   file that was written moments ago and does not load gets the same grace the candidate gives it.
 * - A flow that would make the shipped code refuse the whole catalog (two spellings of one name, a child named `self`,
 *   a module that never finishes loading) is left out, so the others stay.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import { FileRouter, FlowInvoker, Incur } from "@smthrs/fs"
import type * as Descriptor from "@smthrs/registry/Descriptor"
import * as Discovery from "@smthrs/registry/Discovery"
import { Effect, FileSystem, Layer, Path } from "effect"
import { registerHooks } from "node:module"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { ageMs, type Entry, FlowTree, missing, sha256, stampOf } from "../src/files.ts"
import { type Arm, type ArmOptions, invoker } from "./arm.ts"

const settleMs = 250
const loadTimeoutMs = 5_000

registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context)
    const version = /\?b=([0-9a-f]+)$/.exec(context.parentURL ?? "")?.[1]
    if (version === undefined || !/^\.{1,2}\//.test(specifier) || resolved.url.includes("?")) return resolved
    return { ...resolved, url: `${resolved.url}?b=${version}` }
  }
})

const platform = Layer.merge(NodeFileSystem.layer, NodePath.layer)
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

type Flow = Descriptor.FlowDescriptor
type Cli = Effect.Success<ReturnType<typeof Incur.createCli>>
interface Part {
  readonly entries: ReadonlyArray<Flow>
  readonly stamps: ReadonlyMap<string, string>
}
interface Built {
  readonly identity: string
  readonly cli: Cli
}

const filesOf = (flow: Flow): ReadonlyArray<string> => [
  flow.path,
  path.dirname(flow.path),
  ...flow.body._tag === "Module"
    ? (flow.body.imports ?? []).map((item) => path.resolve(path.dirname(flow.path), item.path))
    : []
]
const versionOf = (flow: Flow): string =>
  flow.body._tag === "Module"
    ? sha256(JSON.stringify([
      flow.body.contentDigest,
      (flow.body.imports ?? []).map((item) => [item.path, item.contentDigest])
    ])).slice(0, 16)
    : "0"
const urlOf = (flow: Flow): string => `${pathToFileURL(flow.path).href}?b=${versionOf(flow)}`
const fresh = (stamps: ReadonlyMap<string, string>) => [...stamps].every(([file, stamp]) => stampOf(file) === stamp)

export const open = async ({ project, root: given }: ArmOptions): Promise<Arm> => {
  const root = path.resolve(given)
  const tree = new FlowTree(root)
  const parts = new Map<string, Part>()
  const singles = new Map<string, Built>()
  let all: Built | undefined
  /** Versions that never finished loading. The CLI would wait for each of them again. */
  const hung = new Set<string>()

  const topOf = (location: string) => path.relative(root, location).split(path.sep)[0]!
  const nameOf = (flow: Flow) =>
    path.relative(root, path.dirname(flow.path)).split(path.sep).map((part) => part.normalize("NFC")).join("/")

  /** Discovery of one top-level directory, by the shipped scanner, repeated until nothing moved underneath it. */
  const partOf = async (top: string, entries: ReadonlyArray<Entry>): Promise<Part> => {
    const files = entries.flatMap((entry) => [entry.directory, entry.file])
    for (let round = 0;; round++) {
      const known = parts.get(top)
      if (known !== undefined && files.every((file) => known.stamps.has(file)) && fresh(known.stamps)) return known
      if (known !== undefined && round >= 50) return known
      const stamps = new Map(files.map((file) => [file, stampOf(file)]))
      const scanned = await Effect.runPromise(
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const narrowed = {
            ...fileSystem,
            readDirectory: ((directory: string, options?: Parameters<typeof fileSystem.readDirectory>[1]) =>
              directory === root
                ? Effect.succeed([top])
                : fileSystem.readDirectory(directory, options)) as typeof fileSystem.readDirectory
          }
          return yield* Discovery.make(narrowed as FileSystem.FileSystem, yield* Path.Path).scan({
            source: "flows",
            root,
            naming: "path",
            confinementRoot: path.resolve(project ?? root)
          })
        }).pipe(Effect.provide(platform))
      )
      for (const file of scanned.entries.flatMap(filesOf)) if (!stamps.has(file)) stamps.set(file, stampOf(file))
      parts.set(top, { entries: scanned.entries, stamps })
    }
  }

  const build = async (flows: ReadonlyArray<Flow>, known: Built | undefined): Promise<Built> => {
    const usable = flows.filter((flow) => !hung.has(urlOf(flow)))
    const identity = usable.map(urlOf).join("\n")
    if (known?.identity === identity) return known
    const urls = new Map(usable.map((flow) => [nameOf(flow), urlOf(flow)]))
    const cli = await Effect.runPromise(
      Effect.gen(function*() {
        const { routes } = yield* FileRouter.scan({ root })
        return yield* Incur.createCli(
          "flows",
          routes.map((route) => route.kind === "module" ? { ...route, sourcePath: urls.get(route.name)! } : route)
        )
      }).pipe(
        Effect.provide(Layer.succeed(FlowInvoker.FlowInvoker, invoker)),
        Effect.provideService(
          Discovery.Discovery,
          Discovery.Discovery.of({ scan: () => Effect.succeed({ entries: usable, warnings: [] } as never) })
        ),
        Effect.provide(platform)
      )
    )
    await known?.cli.close()
    return { identity, cli }
  }

  /** Loads a flow ahead of the CLI. Node keeps the module, so the CLI's own import finds it. */
  const preload = async (flow: Flow): Promise<boolean> => {
    if (flow.body._tag !== "Module" || !flow.modelInvocable) return true
    const url = urlOf(flow)
    if (hung.has(url)) return false
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        hung.add(url)
        reject(new Error("timeout"))
      }, loadTimeoutMs)
    })
    try {
      await Promise.race([import(url), late])
      return true
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  const listing = async (): Promise<Cli> => {
    const byTop = new Map<string, Array<Entry>>()
    for (const entry of tree.entries()) {
      const top = topOf(entry.directory)
      byTop.set(top, [...byTop.get(top) ?? [], entry])
    }
    for (const top of parts.keys()) if (!byTop.has(top)) parts.delete(top)
    for (const [top, entries] of byTop) await partOf(top, entries)
    const found = [...byTop.keys()].flatMap((top) => parts.get(top)!.entries)
    const counts = new Map<string, number>()
    for (const flow of found) counts.set(nameOf(flow), (counts.get(nameOf(flow)) ?? 0) + 1)
    const claimsSelf = (name: string) => /\/self$/.test(name) && counts.has(name.slice(0, -"/self".length))
    const unique = found.filter((flow) => counts.get(nameOf(flow)) === 1 && !claimsSelf(nameOf(flow)))
    await Promise.all(unique.map(preload))
    all = await build(unique, all)
    return all.cli
  }

  const calling = async (name: string): Promise<Cli> => {
    const deadline = Date.now() + settleMs
    for (;;) {
      const entries = tree.find(name)
      const part = entries.length === 1 ? await partOf(topOf(entries[0]!.directory), entries) : undefined
      const flow = part?.entries.find((item) => nameOf(item) === name)
      if (flow !== undefined && await preload(flow)) {
        if (!filesOf(flow).every((file) => part!.stamps.get(file) === stampOf(file))) continue
        const built = await build([flow], singles.get(name))
        singles.set(name, built)
        return built.cli
      }
      const files = flow === undefined ? [path.join(root, name), path.join(root, name, "flow.ts")] : filesOf(flow)
      const recent = files.some((file) => stampOf(file) !== missing && ageMs(stampOf(file)) < settleMs)
      if (!recent || Date.now() >= deadline) return (await build(flow === undefined ? [] : [flow], undefined)).cli
      await sleep(10)
    }
  }

  return {
    fetch: async (request) => {
      const name = new URL(request.url).pathname.slice(1).split("/").map(decodeURIComponent).join("/").normalize("NFC")
      return (request.method === "POST" && name !== "mcp" ? await calling(name) : await listing()).fetch(request)
    },
    close: async () => {
      for (const { cli } of [...singles.values(), ...all === undefined ? [] : [all]]) await cli.close()
    }
  }
}
