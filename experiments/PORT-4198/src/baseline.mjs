/**
 * The two designs the prototype is measured against.
 *
 * `today` is the repository's gate as `browser-check.mjs` runs it: the original
 * `hiddenHostAccess`, unmodified, and a load in a Node worker thread.
 *
 * `improved` keeps that design (a flat list of host reads per bundle) and gives
 * it the best the stack allows: a tree-shaken bundle per export, a load on the
 * real host, and every free global the real host lacks instead of three names.
 * A `typeof` operand and an optional read do not count against an export.
 */
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Worker } from "node:worker_threads"
import ts from "typescript"
import { analyze } from "./scope.mjs"
import { original } from "./toolchain.mjs"

const loader = `const { parentPort, workerData } = require("node:worker_threads")
globalThis.self = globalThis
import(workerData).then(() => parentPort.postMessage(true), () => parentPort.postMessage(false))`

/** The original gate's worker load. */
export const loadsInNodeWorker = async (code) => {
  const file = join(await mkdtemp(join(tmpdir(), "hostproof-node-")), "bundle.mjs")
  await writeFile(file, code)
  const worker = new Worker(loader, { eval: true, workerData: pathToFileURL(file).href })
  const outcome = await new Promise((settle) => {
    const timer = setTimeout(() => settle(false), 60_000)
    const done = (value) => {
      clearTimeout(timer)
      settle(value)
    }
    worker.once("message", done)
    worker.once("error", () => done(false))
  })
  await worker.terminate()
  return outcome
}

/** Whether the original gate passes a bundle, holding every module to its strict rule. */
export const today = async (code) =>
  original.hiddenHostAccess(code, () => true).length === 0 && await loadsInNodeWorker(code)

/** Host reads the improved gate reports in a bundle; `profile.typeof` answers for the host. */
export const improvedReads = (code, profile) => {
  const { isName, resolve, source } = analyze(code)
  const found = new Set()
  const visit = (node) => {
    if (ts.isIdentifier(node) && !isName(node) && resolve(node) === undefined && node.text !== "undefined" && node.text !== "arguments") {
      const parent = node.parent
      const guarded = ts.isTypeOfExpression(parent) || parent.expression === node && parent.questionDotToken !== undefined
      if (!guarded && profile.typeof([node.text]) === "undefined") found.add(node.text)
      if ((node.text === "eval" || node.text === "Function") && (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
        parent.expression === node && profile.can("codegen") === false) found.add(node.text)
      if (node.text === "WebAssembly" && ts.isPropertyAccessExpression(parent) &&
        /^(?:compile|Module|instantiate)$/.test(parent.name.text) && profile.can("wasmCompile") === false) {
        found.add(`WebAssembly.${parent.name.text}`)
      }
      if (node.text === "globalThis" && ts.isPropertyAccessExpression(parent) && parent.questionDotToken === undefined &&
        (ts.isPropertyAccessExpression(parent.parent) || ts.isCallExpression(parent.parent)) &&
        parent.parent.expression === parent && parent.parent.questionDotToken === undefined &&
        profile.typeof([parent.name.text]) === "undefined") found.add(parent.name.text)
    } else if (
      ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      !(ts.isStringLiteralLike(node.arguments[0]) && profile.module(node.arguments[0].text) !== false)
    ) found.add(node.getText(source).slice(0, 60))
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...found]
}

/** `improvedReads` once the host has answered for every name. */
export const settledReads = async (code, profile) => {
  let reads = improvedReads(code, profile)
  while (profile.pending) {
    await profile.measure()
    reads = improvedReads(code, profile)
  }
  return reads
}
