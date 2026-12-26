/** Starts one cold process, times it from outside, and checks what it did. */
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { expect } from "vitest"
import { childEnvironment } from "../child-environment.ts"
import type { Receipt, Run } from "./receipt.ts"

const entry = fileURLToPath(new URL("./entry.ts", import.meta.url))

/** How many cells the process's first run settles, and how many each later run does. */
export interface Cells {
  readonly cold: number
  readonly warm: number
}

export interface ColdStart {
  /** From just before the process is spawned to its first settled cell, on this process's clock. */
  readonly firstCellMs: number
  readonly receipt: Receipt
}

/**
 * Runs `entry.ts` in a new process and resolves once it has exited cleanly.
 *
 * A nonzero exit, a signal or anything on stderr rejects: a start that warned
 * or half-failed is not a sample.
 */
export const coldStart = (cells: Cells): Promise<ColdStart> =>
  new Promise((resolve, reject) => {
    let stdout = ""
    let stderr = ""
    let firstCellMs: number | undefined
    const spawned = performance.now()
    const child = spawn(
      process.execPath,
      ["--import=vibelang/register", entry, String(cells.cold), String(cells.warm)],
      { env: childEnvironment(), stdio: ["ignore", "pipe", "pipe"], timeout: 120_000, killSignal: "SIGKILL" }
    )
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk
      if (firstCellMs === undefined && stdout.startsWith("first-cell\n")) firstCellMs = performance.now() - spawned
    })
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk
    })
    child.once("error", reject)
    child.once("close", (code, signal) => {
      const lines = stdout.trimEnd().split("\n")
      if (code !== 0 || stderr !== "" || firstCellMs === undefined || lines.length !== 2) {
        reject(new Error(`The cold process ended with ${signal ?? code}\nstdout: ${stdout}\nstderr: ${stderr}`))
        return
      }
      resolve({ firstCellMs, receipt: JSON.parse(lines[1]!) as Receipt })
    })
  })

/** The totals the host answers, one for each cell that calls it. */
const totals = (cells: number): ReadonlyArray<number> =>
  Array.from({ length: cells - 1 }, (_, cell) => 2 ** (cell + 1) - 1)

const expectRun = (run: Run, cells: number): void => {
  const answered = totals(cells)
  expect({
    cells: run.cells,
    realms: run.realms,
    asked: run.askedMs.length,
    settled: run.settledMs.length,
    calls: run.calls,
    prints: run.prints,
    transitions: run.transitions,
    total: run.total
  }).toEqual({
    cells,
    // The run's cells share one realm. Opening one for each cell would lose `total`.
    realms: 1,
    asked: cells,
    settled: cells,
    // Each cell calls the host once, with the total the cell before it left.
    calls: [0, ...answered.slice(0, -1)],
    prints: [...answered.map((total) => `total=${total}`), ""],
    transitions: [...answered.map(() => "continue"), "complete"],
    total: answered.at(-1)
  })
  // The model is asked for a cell before that cell settles, and not again until it has.
  const marks = run.askedMs.flatMap((asked, cell) => [asked, run.settledMs[cell]!])
  expect(marks).toEqual([...marks].sort((left, right) => left - right))
}

/**
 * Checks everything about a receipt that does not depend on the machine.
 *
 * The WebAssembly counts hold the sandbox to one engine for each set of
 * services. They are upper bounds, so an engine built later or kept between
 * services still passes, and one built again for a run does not.
 */
export const expectColdStart = ({ firstCellMs, receipt }: ColdStart, cells: Cells): void => {
  expectRun(receipt.cold, cells.cold)
  expectRun(receipt.reused, cells.warm)
  expectRun(receipt.rebuilt, cells.warm)
  const { cold, rebuilt, rebuiltServices, reused, services } = receipt.wasm
  expect(reused).toEqual({ compile: 0, instantiate: 0 })
  expect(services.compile + cold.compile).toBeLessThanOrEqual(1)
  expect(services.instantiate + cold.instantiate).toBeLessThanOrEqual(1)
  expect(rebuiltServices.compile + rebuilt.compile).toBeLessThanOrEqual(1)
  expect(rebuiltServices.instantiate + rebuilt.instantiate).toBeLessThanOrEqual(1)
  // The phases follow one another inside the interval the parent timed.
  expect(receipt.bootMs + receipt.importMs + receipt.servicesMs + receipt.cold.settledMs[0]!).toBeLessThan(firstCellMs)
}
