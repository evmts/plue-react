/**
 * Sampled call truth: calls every function an entry exposes, on a real host,
 * with a few plain arguments, runs what comes back if it is an Effect, and keeps
 * the failures only a missing host feature explains. Code that records what it
 * runs in a `hostproofHits` set on the global object gets back, as `hits`, what
 * ran only after loading.
 */
import { esbuild, bundle, repoRoot } from "./toolchain.mjs"

const caller = `import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Cause from "effect/Cause"
import * as subject from "entry.js"
const host = /is not defined|Code generation from strings|Wasm code generation|Disallowed operation|is not implemented|unenv|No such module/
const inputs = [[], [{}], ["x"], [{}, {}], ["x", "x"], [0], [new Uint8Array(1)], [() => ({})]]
const isNamespace = (value) => value !== null && typeof value === "object" && (value[Symbol.toStringTag] === "Module" || Object.values(Object.getOwnPropertyDescriptors(value)).some((each) => each.get !== undefined))
const failures = {}
const atLoad = new Set(globalThis.hostproofHits)
let called = 0
const note = (name, error) => { const text = String(error?.message ?? error); if (host.test(text)) failures[name] ??= text.slice(0, 200) }
const settle = async (name, value) => {
  if (Effect.isEffect(value)) {
    const exit = await Effect.runPromiseExit(value.pipe(Effect.scoped, Effect.timeout(50)))
    if (Exit.isFailure(exit)) note(name, Cause.pretty(exit.cause))
  } else if (typeof value?.then === "function") await Promise.race([value, new Promise((done) => setTimeout(done, 50))])
}
const visit = async (value, name, depth) => {
  if (isNamespace(value)) {
    if (depth > 0) for (const key of Object.keys(value)) await visit(value[key], name === "" ? key : name + "." + key, depth - 1)
    return
  }
  if (Effect.isEffect(value)) { called++; try { await settle(name, value) } catch (error) { note(name, error) } }
  if (typeof value !== "function") return
  for (const args of inputs) {
    called++
    try { await settle(name, value(...args)) } catch (error) { note(name, error) }
  }
}
export const hostproof = async () => { await visit(subject, "", 3); const hits = [...globalThis.hostproofHits ?? []].filter((each) => !atLoad.has(each)); return { called, failures, hits } }`

let built
/** The caller, bundled once, with the entry left for the host to resolve. */
const callerCode = async () =>
  built ??= (await esbuild.build({
    stdin: { contents: caller, resolveDir: `${repoRoot}/packages/smithers/flows`, loader: "js" },
    bundle: true,
    write: false,
    platform: "browser",
    conditions: ["workerd", "worker", "browser"],
    format: "esm",
    target: "es2022",
    external: ["entry.js"],
    logLevel: "silent"
  })).outputFiles[0].text

/** Exercises already bundled code. */
export const exerciseCode = async (host, code) => host.run(await callerCode(), code)

/** The given root exports of an entry as one bundle. */
export const rootsBundle = (entry, roots) =>
  bundle("workerd", { contents: `export { ${roots.join(", ")} } from ${JSON.stringify(entry)}` }, entry)

export const exercise = async (host, entry, roots) => exerciseCode(host, (await rootsBundle(entry, roots)).code)
