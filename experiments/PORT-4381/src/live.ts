/**
 * A flow catalog that answers from the files as they are when the request arrives.
 *
 * Every request compares stamps first, so an unchanged tree costs only `stat` calls and nothing watches the disk. A
 * changed flow is described from its syntax, without running it, and runs under a version that names the bytes of the
 * flow and of everything it imports by relative path. Every answer says which version ran.
 */
import { FlowInvoker, FsError, Route } from "@smthrs/fs"
import * as SchemaRef from "@smthrs/registry/Descriptor"
import * as ModuleFlow from "@smthrs/registry/ModuleFlow"
import { Cause, Effect, Exit, Option } from "effect"
import * as Schema from "effect/Schema"
import * as SchemaAST from "effect/SchemaAST"
import * as fs from "node:fs"
import { createRequire } from "node:module"
import * as path from "node:path"
import { ageMs, type Entry, FileTable, FlowTree, isRacy, missing, sha256, stampOf } from "./files.ts"
import * as Loader from "./loader.ts"
import { analyze, isRelative, type Module, type Problem } from "./module.ts"
import { type Declaration, declarationOf, type JsonSchema, toJson } from "./schema.ts"

export interface Listed {
  readonly name: string
  readonly version: string
  readonly status: "ready" | "broken"
  readonly description: string | undefined
  /** Absent only for a flow whose schema needs the module to run and which has not run yet. */
  readonly input: JsonSchema | undefined
  /** Why the flow cannot run now. Its description and schema are then the last ones that worked. */
  readonly problem?: Problem | undefined
}

export type Answer =
  | { readonly ok: true; readonly data: unknown; readonly version: string }
  | { readonly ok: false; readonly error: Failure; readonly version?: string | undefined }

export interface Failure {
  readonly code: FsError.Code | "flow_broken" | "version_changed"
  readonly message: string
  readonly problem?: Problem | undefined
}

export interface Options {
  readonly root: string
  readonly invoker: FlowInvoker.FlowInvoker["Service"]
  /** How long a call waits for a file that was just written and does not parse, in case a save is still landing. */
  readonly settleMs?: number | undefined
  readonly loadTimeoutMs?: number | undefined
  /** Where to keep what was learned, so the next process starts from it. Never inside the flow tree by default. */
  readonly indexFile?: string | undefined
}

interface Summary {
  readonly digest: string
  /** Specifier to line. */
  readonly relative: ReadonlyArray<readonly [string, number]>
  readonly problem?: Problem | undefined
  readonly hasDefault: boolean
}

interface Snapshot {
  readonly entry: Entry
  readonly version: string
  readonly nodes: ReadonlyMap<string, Loader.Node>
  readonly problem: Problem | undefined
  /** Whether a file of this flow changed so recently that a save may still be in progress. */
  readonly settling: boolean
}

interface Described {
  readonly version: string
  readonly declaration: Declaration
  /** Files of installed packages the description was read from, with their digests. They are not part of a version. */
  readonly packages: ReadonlyArray<readonly [string, string]>
}

/** What a host is given beyond today's invocation: the version, and a URL that imports exactly that version. */
interface Running {
  readonly name: string
  readonly flow: Loaded
  readonly version: string
  readonly source: string
}

type Loaded = Effect.Success<ReturnType<typeof Route.load>>

/** A file changed between two looks at it; the request starts over. */
class Moved extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const digestOfNothing = sha256("")
const indexFormat = 1

export class LiveCatalog {
  readonly #settleMs: number
  readonly #loadTimeoutMs: number
  readonly #invoker: Options["invoker"]
  readonly #indexFile: string | undefined
  readonly #tree: FlowTree
  readonly #table = new FileTable()
  readonly #summaries = new Map<string, Summary>()
  readonly #syntax = new Map<string, Module>()
  readonly #described = new Map<string, Described>()
  readonly #loads = new Map<string, Promise<Loaded>>()
  /** Why a version could not be loaded the last time it was tried. */
  readonly #unready = new Map<string, FsError.FsError>()
  readonly #assembled = new Map<string, Snapshot>()
  #saving: NodeJS.Timeout | undefined
  #dirty = false
  /** Listed schemas that a loaded module contradicted. */
  corrected = 0
  /** Flows whose module ran only so that they could be listed. */
  loadedToList = 0

  constructor(options: Options) {
    this.#settleMs = options.settleMs ?? 250
    this.#loadTimeoutMs = options.loadTimeoutMs ?? 5_000
    this.#invoker = options.invoker
    this.#indexFile = options.indexFile
    this.#tree = new FlowTree(options.root)
    if (!fs.statSync(this.#tree.root, { throwIfNoEntry: false })?.isDirectory()) {
      throw new FsError.FsError({
        code: "root_missing",
        method: "LiveCatalog",
        description: "The flow root is not a directory"
      })
    }
    this.#restore()
  }

  // ---- Snapshots ----------------------------------------------------------------------------------------------------

  #summary(file: string, digest: string): Summary {
    const known = this.#summaries.get(file)
    if (known?.digest === digest) return known
    const bytes = fs.readFileSync(file)
    // The caller verifies stamps after the walk, so bytes newer than the digest only cost another round.
    const analysis = analyze(file, bytes)
    const summary: Summary = "problem" in analysis
      ? { digest, relative: [], problem: analysis.problem, hasDefault: false }
      : { digest, relative: [...analysis.module.relative], hasDefault: analysis.module.default !== undefined }
    if (sha256(bytes) !== digest) return summary
    if ("module" in analysis) this.#keepSyntax(file, digest, analysis.module)
    this.#summaries.set(file, summary)
    this.#dirty = true
    return summary
  }

  #keepSyntax(file: string, digest: string, module: Module) {
    this.#syntax.set(`${digest}:${file}`, module)
    // Syntax trees are large and cheap to rebuild.
    if (this.#syntax.size > 256) this.#syntax.delete(this.#syntax.keys().next().value!)
  }

  #module(file: string, digest: string): Module | undefined {
    const known = this.#syntax.get(`${digest}:${file}`)
    if (known !== undefined) return known
    let bytes: Uint8Array
    try {
      bytes = fs.readFileSync(file)
    } catch {
      throw new Moved()
    }
    if (sha256(bytes) !== digest) throw new Moved()
    const analysis = analyze(file, bytes)
    if ("problem" in analysis) return undefined
    this.#keepSyntax(file, digest, analysis.module)
    return analysis.module
  }

  /** Reads the entries' closures so that every file held its recorded bytes at one common instant. */
  async #snapshot(entries: ReadonlyArray<Entry>): Promise<ReadonlyArray<Snapshot>> {
    for (let round = 0;; round++) {
      const stamps = new Map<string, string>()
      const digests = new Map<string, string>()
      const reals = new Map<string, string>()
      const edges = new Map<string, Map<string, string>>()
      const problems = new Map<string, Problem>()
      const pending = entries.map((entry) => entry.file)
      while (pending.length > 0) {
        const file = pending.pop()!
        if (stamps.has(file)) continue
        const record = this.#table.check(file)
        stamps.set(file, record.stamp)
        digests.set(file, record.digest)
        reals.set(file, record.real)
        const links = new Map<string, string>()
        edges.set(file, links)
        if (record.digest === "") continue
        let summary: Summary
        try {
          summary = this.#summary(file, record.digest)
        } catch {
          // Deleted since its digest was taken; the check below sees the new stamp and starts over.
          continue
        }
        if (summary.problem !== undefined) problems.set(file, summary.problem)
        for (const [specifier] of summary.relative) {
          const target = path.resolve(path.dirname(record.real), specifier.replace(/[?#].*$/, ""))
          links.set(specifier, target)
          pending.push(target)
        }
      }
      // A writer that never pauses must not hold a request forever; after enough rounds the last read stands.
      const stable = [...stamps].every(([file, stamp]) => stampOf(file) === stamp)
      if (!stable && round < 50) {
        if (round > 3) await sleep(1)
        continue
      }
      return entries.map((entry) => this.#assemble(entry, stamps, digests, reals, edges, problems))
    }
  }

  #assemble(
    entry: Entry,
    stamps: ReadonlyMap<string, string>,
    digests: ReadonlyMap<string, string>,
    reals: ReadonlyMap<string, string>,
    edges: ReadonlyMap<string, ReadonlyMap<string, string>>,
    problems: ReadonlyMap<string, Problem>
  ): Snapshot {
    const settling = (files: Iterable<string>) => {
      // A missing file is as recent as the directory it is missing from: some editors save by deleting first.
      for (const file of files) {
        const stamp = stamps.get(file) === missing ? stampOf(path.dirname(file)) : stamps.get(file)!
        if (ageMs(stamp) < this.#settleMs) return true
      }
      return false
    }
    const known = this.#assembled.get(entry.file)
    if (known !== undefined && [...known.nodes].every(([file, node]) => digests.get(file) === node.digest)) {
      return { ...known, entry, settling: settling(known.nodes.keys()) }
    }
    const reach = (from: string): ReadonlyArray<string> => {
      const seen = new Set([from])
      for (const file of seen) for (const next of edges.get(file)!.values()) seen.add(next)
      return [...seen]
    }
    const closure = reach(entry.file)
    const relative = (file: string) => path.relative(this.#tree.root, reals.get(file)!)
    const nodes = new Map<string, Loader.Node>()
    let problem: Problem | undefined
    for (const file of closure) {
      const files = closure.length === 1 ? closure : reach(file)
      // Paths relative to the root, so the same tree has the same versions wherever it is checked out.
      const identity = files.map((member) => `${relative(member)}\0${digests.get(member)}`).sort()
      nodes.set(file, {
        file: reals.get(file)!,
        digest: digests.get(file)!,
        version: sha256([relative(file), ...identity].join("\n")).slice(0, 16),
        edges: edges.get(file)!
      })
      problem ??= problems.get(file)
      for (const [specifier, target] of edges.get(file)!) {
        if (digests.get(target) !== "") continue
        const line = this.#summaries.get(file)?.relative.find(([name]) => name === specifier)?.[1]
        problem ??= { file, line, message: `Cannot find module "${specifier}"` }
      }
    }
    if (problem === undefined && path.extname(entry.file) === ".ts" && !this.#summaries.get(entry.file)?.hasDefault) {
      problem = {
        file: entry.file,
        message: digests.get(entry.file) === digestOfNothing ? "The file is empty" : "The module has no default export"
      }
    }
    const version = nodes.get(entry.file)!.version
    const snapshot = { entry, version, nodes, problem, settling: settling(nodes.keys()) }
    this.#assembled.set(entry.file, snapshot)
    return snapshot
  }

  // ---- Descriptions -------------------------------------------------------------------------------------------------

  #describe(snapshot: Snapshot): Declaration {
    const known = this.#described.get(snapshot.entry.name)
    if (
      known?.version === snapshot.version &&
      known.packages.every(([file, digest]) => this.#table.check(file).digest === digest)
    ) return known.declaration
    const packages = new Map<string, string>()
    const declaration = this.#read(snapshot, packages)
    this.#described.set(snapshot.entry.name, { version: snapshot.version, declaration, packages: [...packages] })
    this.#dirty = true
    return declaration
  }

  #read(snapshot: Snapshot, packages = new Map<string, string>()): Declaration {
    const visible = (from: string, specifier: string): Module | undefined => {
      const target = snapshot.nodes.get(snapshot.nodes.get(from)?.edges.get(specifier) ?? "")
      if (target !== undefined) return target.digest === "" ? undefined : this.#module(target.file, target.digest)
      let file: string
      try {
        file = isRelative(specifier) ? path.resolve(path.dirname(from), specifier) : createRequire(from).resolve(specifier)
      } catch {
        return undefined
      }
      const { digest } = this.#table.check(file)
      if (digest === "") return undefined
      packages.set(file, digest)
      return this.#module(file, digest)
    }
    const module = this.#module(snapshot.entry.file, snapshot.nodes.get(snapshot.entry.file)!.digest)
    const read = module === undefined || path.extname(snapshot.entry.file) === ".vibe"
      ? undefined
      : declarationOf(module, visible)
    return read ?? this.#shipped(snapshot.entry)
  }

  /** What the registry's own reader finds: the answer for VibeLang entries and for declaration forms not known here. */
  #shipped(entry: Entry): Declaration {
    const { descriptor, tag } = ModuleFlow.fromModule({
      text: fs.readFileSync(entry.file, "utf8"),
      path: entry.file,
      naming: "path",
      name: Option.some(entry.name),
      dirBasename: path.basename(entry.directory),
      provenance: new SchemaRef.Provenance({ source: "flows", root: this.#tree.root })
    })
    const found = Option.getOrUndefined(descriptor)
    return {
      tag: Option.getOrUndefined(tag),
      description: found?.description,
      modelInvocable: found?.modelInvocable ?? true,
      input: undefined,
      opaque: `No declaration this reader knows in ${entry.file}`
    }
  }

  // ---- Loading ------------------------------------------------------------------------------------------------------

  /** Loads one version once. `undefined` means the files moved on before they could be read. */
  #load(snapshot: Snapshot): Promise<Loaded> | undefined {
    const known = this.#loads.get(snapshot.version)
    if (known !== undefined) return known
    try {
      if (!Loader.admit(snapshot.nodes)) return undefined
    } catch {
      return undefined
    }
    const { file, name } = snapshot.entry
    const url = Loader.urlOf(snapshot.nodes.get(file)!)
    const route: Route.Route = {
      name,
      segments: name.split("/"),
      kind: "module",
      sourcePath: url,
      description: Option.none(),
      input: new SchemaRef.SchemaRefModule({ path: file, field: "input" }),
      output: new SchemaRef.SchemaRefModule({ path: file, field: "output" }),
      capabilities: [],
      effects: { reads: [], writes: [], mode: "expected", onConflict: "serialize", tier: "irreversible" },
      modelInvocable: true,
      placement: Option.none(),
      ui: Option.none()
    }
    const load = Effect.runPromise(Route.load(route).pipe(Effect.timeoutOrElse({
      duration: this.#loadTimeoutMs,
      orElse: () =>
        Effect.fail(
          new FsError.FsError({
            code: "load_failed",
            method: "LiveCatalog.load",
            description: `The flow module did not finish loading within ${this.#loadTimeoutMs} ms`,
            path: name
          })
        )
    })))
    this.#loads.set(snapshot.version, load)
    load.then((flow) => {
      this.#unready.delete(snapshot.version)
      this.#confirm(snapshot, flow)
    }, (error) => {
      this.#unready.set(snapshot.version, error)
      // Node remembers a module that threw, and one that was only slow may be ready next time.
      this.#loads.delete(snapshot.version)
    })
    return load
  }

  /** The loaded schema is the authority; what was read from syntax is replaced when the two differ. */
  #confirm(snapshot: Snapshot, flow: Loaded) {
    const known = this.#described.get(snapshot.entry.name)
    if (known?.version !== snapshot.version) return
    let actual: JsonSchema
    try {
      actual = toJson(flow.input as Schema.Top)
    } catch {
      // A schema JSON cannot describe. It still decodes calls; the listing says nothing about it.
      actual = { schema: {}, definitions: {} }
    }
    const listed = known.declaration.input
    if (listed !== undefined && JSON.stringify(listed) === JSON.stringify(actual)) return
    if (listed !== undefined) this.corrected++
    const description = known.declaration.description ?? flow.description
    this.#described.set(snapshot.entry.name, {
      version: snapshot.version,
      declaration: { ...known.declaration, description, input: actual, opaque: undefined },
      packages: known.packages
    })
    this.#dirty = true
  }

  // ---- Requests -----------------------------------------------------------------------------------------------------

  /** Every flow under the root now. One that is broken, or shares its name, is listed as such and hides no other. */
  async list(): Promise<ReadonlyArray<Listed>> {
    for (let round = 0;; round++) {
      try {
        return await this.#listOnce()
      } catch (error) {
        if (!(error instanceof Moved) || round >= 50) throw error
        await sleep(1)
      }
    }
  }

  async #listOnce(): Promise<ReadonlyArray<Listed>> {
    const previous = new Map(this.#described)
    const entries = this.#tree.entries()
    const named = new Map<string, Array<Entry>>()
    for (const entry of entries) named.set(entry.name, [...named.get(entry.name) ?? [], entry])
    const listed: Array<Listed> = []
    const opaque: Array<Snapshot> = []
    const snapshots = await this.#snapshot(entries)
    for (const snapshot of snapshots) {
      const { name } = snapshot.entry
      const sharing = named.get(name)!
      if (sharing.length > 1) {
        if (sharing[0] === snapshot.entry) listed.push(this.#broken(snapshot, undefined, sameName(sharing)))
        continue
      }
      if (snapshot.problem !== undefined) {
        // An entry that parses still says whether it is meant to be listed, whatever is wrong with what it imports.
        const last = previous.get(name)?.declaration
        const now = this.#summaries.get(snapshot.entry.file)?.hasDefault === true ? this.#read(snapshot) : last
        if (now?.modelInvocable !== false) listed.push(this.#broken(snapshot, last ?? now, snapshot.problem))
        continue
      }
      const declaration = this.#describe(snapshot)
      // The shipped scan leaves both out too; a call to the second kind says why.
      if (!declaration.modelInvocable || declaration.description === undefined) continue
      const unready = this.#unready.get(snapshot.version)
      if (unready !== undefined) {
        listed.push(this.#broken(snapshot, declaration, { file: snapshot.entry.file, message: unready.description }))
        continue
      }
      if (declaration.input === undefined) opaque.push(snapshot)
      listed.push({
        name,
        version: snapshot.version,
        status: "ready",
        description: declaration.description,
        input: declaration.input
      })
    }
    if (opaque.length > 0) {
      // Only these flows run to be listed, all at once, so one that hangs costs its own timeout and no more.
      await Promise.all(opaque.map(async (snapshot) => {
        this.loadedToList++
        await this.#load(snapshot)?.catch(() => {})
        const index = listed.findIndex((item) => item.name === snapshot.entry.name)
        const unready = this.#unready.get(snapshot.version)
        const known = this.#described.get(snapshot.entry.name)
        if (unready !== undefined) {
          const problem = { file: snapshot.entry.file, message: unready.description }
          listed[index] = this.#broken(snapshot, known?.declaration, problem)
        } else if (known?.version === snapshot.version) {
          listed[index] = { ...listed[index]!, input: known.declaration.input }
        }
      }))
    }
    const used = new Set(snapshots.flatMap((snapshot) => [...snapshot.nodes.keys()]))
    for (const { packages } of this.#described.values()) for (const [file] of packages) used.add(file)
    for (const file of this.#table.records.keys()) if (!used.has(file)) this.#table.records.delete(file)
    for (const name of this.#described.keys()) if (!named.has(name)) this.#described.delete(name)
    for (const [file, snapshot] of this.#assembled) if (!named.has(snapshot.entry.name)) this.#assembled.delete(file)
    if (this.#dirty && this.#indexFile !== undefined) {
      this.#saving ??= setTimeout(() => this.save(), 250)
      this.#saving.unref()
    }
    return listed
  }

  #broken(snapshot: Snapshot, last: Declaration | undefined, problem: Problem): Listed {
    return {
      name: snapshot.entry.name,
      version: snapshot.version,
      status: "broken",
      description: last?.description,
      input: last?.input,
      problem
    }
  }

  /** Runs one flow as it is on disk now. With `version`, refuses to run anything but that version. */
  async call(name: string, input: unknown, options: { readonly version?: string | undefined } = {}): Promise<Answer> {
    const deadline = Date.now() + this.#settleMs
    for (;;) {
      const found = this.#tree.find(name)
      if (found.length === 0) {
        const recent = ageMs(stampOf(path.join(this.#tree.root, name))) < this.#settleMs
        if (recent && stampOf(path.join(this.#tree.root, name)) !== missing && Date.now() < deadline) {
          await sleep(10)
          continue
        }
        return refused("unknown_command", `No flow is named "${name}"`)
      }
      if (found.length > 1) return refused("duplicate_route", sameName(found).message, sameName(found))
      const [snapshot] = await this.#snapshot(found)
      const { problem, settling, version } = snapshot!
      if (problem !== undefined) {
        if (settling && Date.now() < deadline) {
          await sleep(10)
          continue
        }
        return { ok: false, version, error: { code: "flow_broken", message: describeProblem(problem), problem } }
      }
      let declaration: Declaration
      try {
        declaration = this.#describe(snapshot!)
      } catch (error) {
        if (error instanceof Moved) continue
        throw error
      }
      if (!declaration.modelInvocable) return refused("unknown_command", `No flow is named "${name}"`)
      if (declaration.description === undefined) {
        return refused("unknown_command", `"${name}" is not offered: a flow needs a literal description`)
      }
      if (options.version !== undefined && options.version !== version) {
        return {
          ok: false,
          version,
          error: { code: "version_changed", message: `"${name}" is now ${version}, not ${options.version}` }
        }
      }
      const loading = this.#load(snapshot!)
      if (loading === undefined) {
        for (const file of snapshot!.nodes.keys()) this.#table.records.delete(file)
        continue
      }
      let flow: Loaded
      try {
        flow = await loading
      } catch (error) {
        return { ok: false, version, error: failure(error) }
      }
      const source = Loader.urlOf(snapshot!.nodes.get(snapshot!.entry.file)!)
      return { ...await this.#run({ name, flow, version, source }, input), version }
    }
  }

  async #run({ flow, name, ...source }: Running, input: unknown): Promise<Answer & object> {
    const schema = flow.input as Schema.Decoder<unknown>
    const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error", errors: "all" })
    const encode = Schema.encodeUnknownEffect(flow.output as Schema.Encoder<unknown>)
    // An empty struct accepts any object, but a flow without fields takes no input.
    if (takesNoFields(schema) && typeof input === "object" && input !== null && Object.keys(input).length > 0) {
      const message = `"${name}" takes no input, but got ${Object.keys(input).join(", ")}`
      return { ok: false, error: { code: "decode_failed", message } }
    }
    const exit = await Effect.runPromiseExit(
      decode(input).pipe(
        Effect.mapError((error) =>
          new FsError.FsError({ code: "decode_failed", method: "LiveCatalog.call", description: error.message })
        ),
        Effect.flatMap((decoded) => this.#invoker.invoke(Object.freeze({ name, flow, input: decoded, ...source }))),
        Effect.flatMap((output) =>
          encode(output).pipe(Effect.mapError(() =>
            new FsError.FsError({
              code: "encode_failed",
              method: "LiveCatalog.call",
              description: "The flow output did not satisfy its schema"
            })
          ))
        )
      )
    )
    if (Exit.isSuccess(exit)) return { ok: true, data: exit.value, version: "" }
    const failed = exit.cause.reasons.find(Cause.isFailReason)
    return { ok: false, error: failure(failed?.error) }
  }

  // ---- The saved index ----------------------------------------------------------------------------------------------

  /** Writes what the next process can reuse: a checksum line, then one JSON document. A listing does so shortly after. */
  save(): void {
    clearTimeout(this.#saving)
    this.#saving = undefined
    const file = this.#indexFile
    if (file === undefined || !this.#dirty) return
    this.#dirty = false
    const records = [...this.#table.records.values()].filter((record) => record.digest !== "")
    const body = JSON.stringify({
      format: indexFormat,
      root: this.#tree.root,
      records,
      summaries: records.flatMap((record) => {
        const summary = this.#summaries.get(record.path)
        return summary?.digest === record.digest ? [[record.path, summary]] : []
      }),
      described: [...this.#described]
    })
    try {
      const temporary = `${file}.${process.pid}`
      fs.writeFileSync(temporary, `${sha256(body)}\n${body}`)
      fs.renameSync(temporary, file)
    } catch {
      // The index only saves work.
    }
  }

  #restore() {
    if (this.#indexFile === undefined) return
    try {
      const text = fs.readFileSync(this.#indexFile, "utf8")
      const body = text.slice(65)
      if (text.slice(0, 64) !== sha256(body)) return
      const saved = JSON.parse(body)
      if (saved.format !== indexFormat || saved.root !== this.#tree.root) return
      for (const record of saved.records) {
        // A racy record is hashed again at its first use; `takenAt` still says when it was read.
        if (!isRacy(record.stamp, record.takenAt)) this.#table.records.set(record.path, record)
      }
      for (const [file, summary] of saved.summaries) this.#summaries.set(file, summary)
      for (const [name, described] of saved.described) this.#described.set(name, described)
    } catch {
      // Absent, truncated or altered: start from the files.
    }
  }

  /** Files read since the start, for the tests. */
  get reads(): number {
    return this.#table.reads
  }
}

const takesNoFields = (schema: Schema.Top): boolean =>
  SchemaAST.isObjects(schema.ast) && schema.ast.propertySignatures.length === 0 &&
  schema.ast.indexSignatures.length === 0

const sameName = (entries: ReadonlyArray<Entry>): Problem => ({
  file: entries[0]!.file,
  message: `${entries.length} directories answer to this name: ${entries.map((entry) => JSON.stringify(entry.directory)).join(", ")}`
})

const describeProblem = (problem: Problem): string =>
  `${problem.message} (${problem.file}${problem.line === undefined ? "" : `:${problem.line}`}${
    problem.column === undefined ? "" : `:${problem.column}`
  })`

const refused = (code: Failure["code"], message: string, problem?: Problem): Answer => ({
  ok: false,
  error: { code, message, ...problem === undefined ? {} : { problem } }
})

const failure = (error: unknown): Failure =>
  error instanceof FsError.FsError
    ? { code: error.code, message: error.description }
    : { code: "invocation_unavailable", message: "The flow failed" }
