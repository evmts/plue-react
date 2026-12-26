/**
 * One small export per way library code meets a host. Nothing here is labelled:
 * the benchmark calls every export on each real host and takes what happened as
 * the answer. An export that returns ran; one that throws or rejects did not.
 *
 * The shapes include ones the walk is known not to follow (see `blind*`).
 */

// Plain needs.
export const bareProcess = () => process.pid
export const bareBuffer = () => Buffer.from("a").toString("hex")
export const bareDocument = () => document.title
export const bareLocalStorage = () => localStorage.length
export const bareSetImmediate = () => setImmediate(() => {})
export const globalMember = () => globalThis.document.title
export const nestedMember = () => navigator.storage.getDirectory()
export const broadcast = () => new BroadcastChannel("x").close()
export const nodeModule = async () => (await import("node:fs")).existsSync("/")
export const generated = () => new Function("return 1")()
export const wasmBytes = async () =>
  (await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))) instanceof WebAssembly.Module

// Needs behind names, functions, classes and objects.
const readTitle = () => document.title
const middle = () => readTitle()
export const deep = () => middle()
const root = globalThis
export const aliasedGlobal = () => root.document.title
const { document: taken } = globalThis
export const destructuredGlobal = () => taken.title
const Generator = Function
export const aliasedFunction = () => new Generator("return 1")()
class Holder {
  title = document.title
}
export const inConstructor = () => new Holder().title
const table = { host: () => Buffer.alloc(1).length, plain: () => 1 }
export const tableHost = () => table.host()
const key = "document"
export const constantKey = () => globalThis[key].title
export const defaultArgument = () => ((encoding = Buffer.isEncoding("hex")) => encoding)()
export const sentCallback = () => [1].map(() => document.title)
export const catchMissesAsync = async () => {
  const read = async () => document.title
  try {
    return read()
  } catch {
    return 0
  }
}
export const rethrows = () => {
  try {
    return document.title
  } catch (error) {
    throw new Error("no page", { cause: error })
  }
}
const abort = (error) => {
  throw new Error("aborted", { cause: error })
}
export const rethrowsThroughHelper = () => {
  try {
    return document.title
  } catch (error) {
    abort(error)
  }
}
export const lazyWasm = () => import("./lazy.mjs").then((module) => module.default())

// The same needs, met by feature detection. These run everywhere.
export const typeofGuard = () => (typeof process === "undefined" ? 0 : process.pid)
export const typeofAnd = () => typeof document !== "undefined" && document.title
export const earlyReturn = () => {
  if (typeof Buffer === "undefined") return "00"
  return Buffer.from([0]).toString("hex")
}
export const optionalChain = () => globalThis.document?.title ?? "none"
export const inGuard = () => ("document" in globalThis ? document.title : "")
const hasDom = typeof document !== "undefined"
export const namedGuard = () => (hasDom ? document.title : "")
const hasPage = () => typeof document !== "undefined"
export const functionGuard = () => (hasPage() ? document.title : 0)
export const caught = () => {
  try {
    return document.title
  } catch {
    return 0
  }
}
export const caughtThroughCall = () => {
  try {
    return readTitle()
  } catch {
    return 0
  }
}
export const caughtAwait = async () => {
  const read = async () => document.title
  try {
    return await read()
  } catch {
    return 0
  }
}
export const lazyModule = async () => (typeof process === "undefined" ? false : (await import("node:fs")).existsSync("/"))
export const fallbackChain = () => (globalThis.setImmediate ?? globalThis.setTimeout)(() => {}, 0) !== null

// Negative controls: names that look like a host's and are not, and shared web APIs.
export const localProcess = () => {
  const process = { pid: 7 }
  return process.pid
}
export const parameterDocument = () => ((document) => document.title)({ title: "x" })
export const propertyNamed = () => ({ process: 1 }).process
export const inString = () => "process.pid and new Function('x')".length
export const tablePlain = () => table.plain()
export const webStandard = async () => (await crypto.subtle.digest("SHA-256", new TextEncoder().encode("a"))).byteLength
export const shadowedFunction = () => {
  const Function = (text) => text
  return Function("return 1")
}

// A deliberate refusal is still a call that does not work.
export const refuses = () => {
  if (typeof document === "undefined") throw new Error("needs a page")
  return document.title
}

// Known blind spots, kept so the score shows them.
const titleOf = (host) => host.document.title
export const blindParameter = () => titleOf(globalThis)
export const blindRuntimeKey = () => globalThis[["docu", "ment"].join("")].title
export const blindConstructor = () => (() => {}).constructor("return 1")()
export const blindReturnedFailure = () => (typeof document === "undefined" ? Promise.reject(new Error("no page")) : 1)
export const blindFlag = () => {
  const state = { ready: false }
  const enable = () => {
    state.ready = typeof document !== "undefined"
  }
  enable()
  return state.ready ? document.title : 0
}
