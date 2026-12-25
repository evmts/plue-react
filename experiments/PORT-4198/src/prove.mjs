/** The proof for one entry point on one host: load it there, then read what each export can still ask of it. */
import { SourceMap } from "node:module"
import { Program, Specialised } from "./demand.mjs"
import { bundle, bundleEach } from "./toolchain.mjs"

const lineStarts = (code) => {
  const starts = [0]
  for (let index = code.indexOf("\n"); index !== -1; index = code.indexOf("\n", index + 1)) starts.push(index + 1)
  return starts
}

/** Bundle offsets as `source:line`. */
export const locator = ({ code, map }) => {
  const starts = lineStarts(code)
  const sources = new SourceMap(map)
  const at = (line, column) => {
    const entry = sources.findEntry(line, column)
    return entry.originalSource === undefined ? `bundle:${line + 1}` : `${entry.originalSource.replace(/^.*node_modules\//, "")}:${entry.originalLine + 1}`
  }
  return {
    at,
    offset: (position) => {
      let low = 0
      let high = starts.length - 1
      while (low < high) {
        const middle = (low + high + 1) >> 1
        if (starts[middle] <= position) low = middle
        else high = middle - 1
      }
      return at(low, position - starts[low])
    }
  }
}

/** Specialises `program` to a host, measuring until no name is left unanswered. */
export const specialise = async (program, profile) => {
  const surface = program.surface()
  for (let round = 0; round < 8; round++) {
    const specialised = new Specialised(program, profile)
    const verdicts = new Map([...surface].map(([name, node]) => [name, specialised.verdict(node)]))
    if (!profile.pending) return { verdicts, rounds: round }
    await profile.measure()
  }
  throw new Error("the host profile did not settle in 8 rounds")
}

const identifier = /^[A-Za-z_$][\w$]*$/

/**
 * Proves `entry` on `host`.
 *
 * Loading is executed, never predicted. When the whole entry does not load,
 * each root export is bundled and loaded alone, because a consumer whose
 * bundler drops the offending module is unaffected.
 */
export const prove = async (entry, host, profile) => {
  const built = await bundle(host.name, { entry })
  const program = new Program(built.code)
  const { at, offset } = locator(built)
  const loaded = await host.run(built.code)
  const { verdicts } = await specialise(program, profile)
  const loads = new Map()
  if (!loaded.loaded) {
    const names = [...program.exports().keys()].filter((name) => identifier.test(name))
    for (const [name, code] of await bundleEach(host.name, entry, names)) loads.set(name, (await host.run(code)).loaded)
  }
  const exports = [...verdicts].map(([name, verdict]) => {
    const describe = (each) => ({
      ...each,
      via: undefined,
      position: undefined,
      chain: each.chain.map(({ name, position }) => `${name} (${offset(position)})`)
    })
    return {
      name,
      load: loads.get(name.split(".")[0]) ?? true,
      call: verdict.verdict,
      breaks: verdict.breaks.map(describe),
      unknowns: verdict.unknowns.map(describe)
    }
  })
  return {
    host: host.name,
    load: loaded.loaded
      ? { ok: true }
      : { ok: false, error: loaded.error, at: loaded.line === undefined ? undefined : at(loaded.line - 1, loaded.column - 1) },
    exports,
    bytes: built.code.length
  }
}
