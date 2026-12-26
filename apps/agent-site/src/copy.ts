import type { FailureCode } from "./contract.ts"
import { LOCAL_LIMITS } from "./limits.ts"

/** Every string the page shows. Few words; nothing the page cannot prove. */
export const DOCS_URL = "https://github.com/smithersai/smithers/tree/main/packages/smithers/agent/docs"

/** Whole kilobytes, rounded down, so "over n KB" is true of every size past the limit. */
const kilobytes = (bytes: number) => `${Math.floor(bytes / 1024)} KB`

export const copy = {
  title: "Smithers Agent",
  lead: "Run the Smithers agent in this tab, or connect your own.",
  /** For index.html: the meta description, and what a browser with scripts off shows. */
  page: {
    description: "Run the Smithers agent in your browser on a scripted model, or connect your own agent.",
    noscript: "This page needs JavaScript."
  },
  /** `label` goes wherever a demo run is shown, so no scripted answer appears without it. */
  demo: { label: "Demo · scripted model", note: "The run stays in this tab.", example: "Example" },
  local: { label: "Your agent", note: "Runs on your machine, with its own model and tools.", message: "Message" },
  actions: {
    run: "Run",
    stop: "Stop",
    again: "Run again",
    connect: "Connect",
    connectOpen: "Connect your agent",
    disconnect: "Disconnect",
    docs: "Docs",
    close: "Close"
  },
  /** The "Connect your agent" dialog. The bridge prints the code. */
  connect: {
    start: "In a Smithers checkout, start the bridge:",
    command: "pnpm --filter @smthrs/agent-site bridge --dir <folder> -- <ACP agent command>",
    code: "Enter the code it prints.",
    // Chrome holds the connection until the visitor answers its own prompt.
    connecting: "Connecting. Allow access if your browser asks."
  },
  pairing: "Pairing code",
  /** `label` names the run's region and `log` its events; `ok` and `failed` are one call's result. */
  run: { label: "Run", log: "Events", ok: "Done", failed: "Failed" },
  states: { idle: "Ready", running: "Running", done: "Done", failed: "Failed", cancelled: "Stopped" },
  failures: {
    limit_time: "The run reached its time limit. Try something smaller.",
    limit_steps: "The run reached its step limit. Try something smaller.",
    limit_output: "The run reached its output limit. Try something smaller.",
    // Only a connected agent takes a typed message, so its limit is the one to name.
    limit_input: `That message is over ${kilobytes(LOCAL_LIMITS.inputBytes)}. Shorten it.`,
    unavailable: "The demo can't run. Reload the page, or try another browser.",
    bridge_unreachable: "This page can't reach the bridge. Start it, allow access if your browser asks, then connect again.",
    bridge_refused: "The bridge refused this page. Use the newest code it printed, in one page at a time.",
    bridge_lost: "The connection to your agent closed. Check that the bridge is running, then connect again.",
    agent_failed: "The agent stopped with an error. For your own agent, see the bridge's terminal.",
    protocol: "The agent sent something this page can't read. Your own agent must speak ACP."
  } satisfies Record<FailureCode, string>
} as const
