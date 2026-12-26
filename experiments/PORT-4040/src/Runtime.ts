/**
 * Which project functions ran while a step was running, and what they depend on.
 *
 * Attribution is by time window, not by async context: an Effect scheduler runs
 * several fibers from one callback, so async context can name the wrong step.
 * Steps that overlap each record the functions of both. That can rerun a step
 * needlessly. It cannot hide a dependency.
 */
import { type Declaration, Program, shared } from "./Program.ts"

let hits = new Uint8Array(4096)

export interface Window {
  readonly ran: Set<number>
  /** Functions that had already run when the step began. */
  readonly before: ReadonlySet<number>
  overlapped: boolean
  unsafe: string | undefined
}

/** `exact` lists what the step used. Otherwise the step depends on the whole program. */
export type Trace =
  | { readonly kind: "exact"; readonly facts: Readonly<Record<string, string>> }
  | { readonly kind: "program"; readonly why: string }
  | { readonly kind: "never"; readonly why: string }

class Runtime {
  readonly program = new Program(process.cwd())
  indexMs = 0
  private readonly active = new Set<Window>()
  private readonly outside = new Set<number>()
  private readonly ever = new Set<number>()
  private readonly foreign: Array<string> = []

  load(url: string, source: string): string {
    const probed = this.program.load(url, source)
    if (this.program.functions.length > hits.length) {
      const larger = new Uint8Array(this.program.functions.length * 2)
      larger.set(hits)
      hits = larger
    }
    for (const window of this.active) window.unsafe ??= `it loaded ${this.program.modules.get(url)!.path} while running`
    return probed
  }

  unsupported(url: string): void {
    this.foreign.push(url)
  }

  private harvest(): void {
    for (let probe = 0; probe < this.program.functions.length; probe++) {
      if (hits[probe] === 0) continue
      hits[probe] = 0
      this.ever.add(probe)
      if (this.active.size === 0) this.outside.add(probe)
      else for (const window of this.active) window.ran.add(probe)
    }
  }

  open(): Window {
    this.harvest()
    const window: Window = { ran: new Set(), before: new Set(this.ever), overlapped: this.active.size > 0, unsafe: undefined }
    for (const other of this.active) other.overlapped = true
    this.active.add(window)
    return window
  }

  close(window: Window): void {
    this.harvest()
    this.active.delete(window)
  }

  /** `site` is the declaration that names the handler, `services` the context keys the program supplied. */
  explain(window: Window, sites: ReadonlyArray<Declaration>, services: ReadonlyArray<string>): Trace {
    const { program } = this
    const facts: Record<string, string> = { [`written:${shared}`]: program.written(shared, window.before) }
    const included = new Map<string, Declaration>()
    let coarse: string | undefined = this.foreign.length > 0 ? `it loads a module this index cannot read: ${this.foreign[0]}` : undefined
    const include = (target: Declaration | string): void => {
      if (typeof target === "string" || included.has(target.id)) return
      included.set(target.id, target)
      facts[`shallow:${target.id}`] = program.shallow(target.id)!
      // State no function has written yet holds what the module's own top level gave it, and any
      // write from here on is traced. Otherwise its value can depend on another step's input.
      if (window.overlapped && program.dirtied(target.id, this.ever).length > 0 || program.dirtied(target.id, window.before).length > 0) {
        coarse ??= `it uses ${target.id}, which other code may already have changed`
      }
      facts[`written:${target.id}`] = program.written(target.id, window.before)
      if (target.computed && !program.isActionSite(target)) facts[`deep:${target.id}`] = program.deep(target.id)!
      else for (const next of program.shallowTargets(target)) include(next)
    }
    if (window.unsafe !== undefined) return { kind: "never", why: window.unsafe }
    if (window.ran.size === 0) return { kind: "program", why: "no project function was seen running" }
    if (sites.length === 0) coarse ??= "its declaration is not at the top level of a module"
    for (const site of sites) include(site)
    for (const probe of window.ran) {
      const node = program.functions[probe]!
      if (node.opaque) return { kind: "never", why: `${node.id} runs code chosen at run time` }
      facts[`shallow:${node.id}`] = program.shallow(node.id)!
      if (node.captures) {
        for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
          if (!window.ran.has(parent.probe) || this.outside.has(parent.probe)) coarse ??= `${node.id} holds a variable set before the step began`
        }
      }
      include(node.owner)
      for (const target of program.shallowTargets(node)) include(target)
    }
    for (const key of services) {
      const tags = [...program.modules.values()].flatMap((module) => module.all.filter((item) => program.mentions(item, key)))
      if (tags.length === 0) coarse ??= `it can read the service ${key}, which no declaration names`
      else if (tags.some((tag) => included.has(tag.id))) coarse ??= `it uses the service ${key}, built outside the step`
    }
    return coarse === undefined ? { kind: "exact", facts } : { kind: "program", why: coarse }
  }

  /** Whether everything a trace recorded reads the same in the program loaded now. */
  holds(facts: Readonly<Record<string, string>>): string | undefined {
    this.harvest()
    for (const [name, hash] of Object.entries(facts)) {
      const now = name.startsWith("written:") ? this.program.written(name.slice(8), this.ever)
        : name.startsWith("deep:") ? this.program.deep(name.slice(5))
        : this.program.shallow(name.slice(8))
      if (now !== hash) return name
    }
    return undefined
  }
}

const slot = globalThis as unknown as { __codeTrace?: Runtime; __probe?: (probe: number) => void }

/** One per process, however many times this module is loaded. */
export const runtime: Runtime = slot.__codeTrace ??= new Runtime()
slot.__probe ??= (probe) => {
  hits[probe] = 1
}
