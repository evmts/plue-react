import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { expect } from "@playwright/test"

const APP = fileURLToPath(new URL("..", import.meta.url))
/** The bridge's own test agent: a real process that speaks ACP over stdio, with no model and no network. */
const AGENT = fileURLToPath(new URL("../test/bridge/fixtures/agent.mjs", import.meta.url))
/** What the page calls it. */
export const AGENT_NAME = "fixture agent"
/** The origin the bridge accepts without being told. */
export const SITE = "https://agent.smithers.sh"

/** One pairing offer, as the bridge printed it. */
export interface Offer {
  /** `<port>.<code>`, which the visitor can type. */
  readonly typed: string
  /** The code alone. */
  readonly code: string
  /** The link for each origin the bridge accepts. */
  readonly links: ReadonlyArray<string>
}

export interface RunningBridge {
  readonly port: number
  readonly folder: string
  /** The `index`-th offer the bridge printed, once it has. Each one pairs one page. */
  readonly offer: (index?: number) => Promise<Offer>
  /** Ends the process at once, as a crash does, and waits until it is gone. */
  readonly kill: () => Promise<void>
}

export interface BridgeOptions {
  /** `false` leaves the bridge its built-in origin only. */
  readonly pageOrigin?: boolean
}

export type StartBridge = (options?: BridgeOptions) => Promise<RunningBridge>

interface Setup {
  readonly port: number
  readonly origin: string
  readonly folder: string
  readonly running: Array<RunningBridge>
}

const readOffers = (output: string): ReadonlyArray<Offer> =>
  output.split(/^Pairing code: /m).slice(1).flatMap((part) => {
    const [, typed, code] = /^(\d+\.([a-z0-9]+))/.exec(part) ?? []
    // The blank line ends an offer, so one still being written isn't read.
    if (typed === undefined || code === undefined || !part.includes("\n\n")) return []
    return [{ typed, code, links: part.split("\n").filter((line) => line.includes(`#connect=${typed}`)) }]
  })

const start = async (setup: Setup, { pageOrigin = true }: BridgeOptions): Promise<RunningBridge> => {
  await mkdir(setup.folder, { recursive: true })
  const child = spawn(process.execPath, [
    "bridge/main.ts",
    ...["--dir", setup.folder, "--port", String(setup.port), "--name", AGENT_NAME],
    ...(pageOrigin ? ["--origin", setup.origin] : []),
    ...["--", process.execPath, AGENT],
    // Its input stays open and silent, as a terminal nobody types in is.
  ], { cwd: APP, stdio: ["pipe", "pipe", "pipe"] })
  let output = ""
  let errors = ""
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    output += text
  })
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    errors += text
  })
  const gone = (): boolean => child.exitCode !== null || child.signalCode !== null
  const running: RunningBridge = {
    port: setup.port,
    folder: setup.folder,
    offer: async (index = 0) => {
      await expect.poll(() => gone() || readOffers(output).length > index, { message: `pairing code ${index} from the bridge`, timeout: 30_000 }).toBe(true)
      const offer = readOffers(output)[index]
      if (offer === undefined) throw new Error(`the bridge stopped before pairing code ${index}:\n${output}${errors}`)
      return offer
    },
    kill: async () => {
      if (gone()) return
      const exited = once(child, "exit")
      child.kill("SIGKILL")
      await exited
    },
  }
  setup.running.push(running)
  await running.offer()
  return running
}

/** Starts the real bridge process, as a visitor does from a checkout, and waits for the code it prints. */
export const bridgeStarter = (setup: Setup): StartBridge => (options = {}) => start(setup, options)
