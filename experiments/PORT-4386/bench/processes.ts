import { type ChildProcess, spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import type { Design, Kind } from "./designs.ts"

export interface Running {
  readonly port: number
  readonly child: ChildProcess
  /** SIGKILL: no handler, finalizer or flush runs. */
  readonly kill: () => Promise<void>
}

export const spawnScript = (script: string, args: ReadonlyArray<string>): Promise<Running> => {
  const path = (name: string) => fileURLToPath(new URL(name, import.meta.url))
  const child = spawn(process.execPath, ["--import", path("../register.mjs"), path(script), ...args], {
    stdio: ["ignore", "pipe", "inherit"]
  })
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
  return new Promise((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`${script} exited with ${code}`)))
    child.stdout!.on("data", (data) => {
      const port = /PORT (\d+)/.exec(String(data))?.[1]
      if (port !== undefined) resolve({ port: Number(port), child, kill: () => (child.kill("SIGKILL"), exited) })
    })
  })
}

export const spawnHost = (config: {
  readonly design: Design
  readonly kind: Kind
  readonly provider: string
  readonly dir: string
  readonly background?: boolean
  readonly port?: number | undefined
}): Promise<Running> =>
  spawnScript("host.ts", [
    config.design,
    config.kind,
    config.provider,
    config.dir,
    String(config.port ?? 0),
    config.background === true ? "background" : "plain"
  ])
