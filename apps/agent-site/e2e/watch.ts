import type { BrowserContext, Page, Request, WebSocket } from "@playwright/test"
import { expect } from "@playwright/test"

/** What a visitor's browser did: the errors it reported, and everything it sent. */
export interface Watch {
  /** Console errors, uncaught errors and policy violations, in every page and worker of the context. */
  readonly problems: Array<string>
  /** Requests, workers' included, as `<method> <url>`. */
  readonly requests: Array<string>
  /** The URL of every WebSocket a page opened. */
  readonly sockets: Array<string>
  /** Accepts the browser's own report of a fault the test injected. Every other problem still fails the test. */
  readonly allowProblem: (pattern: RegExp) => void
  /** Fails if there was any other problem. */
  readonly check: () => Promise<void>
}

const VIOLATION = "agentSiteViolation"

/** The two messages read here from a worker's own DevTools session. */
interface WorkerMessage {
  readonly method?: string
  readonly params?: {
    readonly entry?: { readonly level: string; readonly text: string; readonly url?: string }
    readonly exceptionDetails?: { readonly text: string; readonly exception?: { readonly description?: string } }
  }
}

/**
 * Reports what Playwright leaves out of a worker's console: requests its policy blocked, scripts that didn't load and
 * errors nothing caught. The browser keeps the entries from before this listens, so the worker's first lines count too.
 */
const watchWorkers = async (page: Page, report: (text: string) => void): Promise<void> => {
  const session = await page.context().newCDPSession(page)
  let id = 0
  session.on("Target.attachedToTarget", ({ sessionId }) => {
    for (const method of ["Log.enable", "Runtime.enable"]) {
      // A worker may be gone before it is asked.
      session.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id: ++id, method }) }).catch(() => undefined)
    }
  })
  session.on("Target.receivedMessageFromTarget", ({ message }) => {
    const { method, params }: WorkerMessage = JSON.parse(message)
    if (method === "Log.entryAdded" && params?.entry?.level === "error") report(`worker: ${params.entry.text} (${params.entry.url ?? ""})`)
    if (method === "Runtime.exceptionThrown") report(`worker: ${params?.exceptionDetails?.exception?.description ?? params?.exceptionDetails?.text}`)
  })
  await session.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: false })
}

/** Watches `context` from before its first page. A violation is counted from the page's event and from the console. */
export const watchContext = async (context: BrowserContext): Promise<Watch> => {
  const problems: Array<string> = []
  const requests: Array<string> = []
  const sockets: Array<string> = []
  const allowed: Array<RegExp> = []
  const listening: Array<Promise<void>> = []

  await context.exposeBinding(VIOLATION, (_, text: string) => {
    problems.push(`policy: ${text}`)
  })
  await context.addInitScript((name) => {
    document.addEventListener("securitypolicyviolation", (event) => {
      const report: unknown = Reflect.get(window, name)
      if (typeof report === "function") report(`${event.effectiveDirective} blocked ${event.blockedURI}`)
    })
  }, VIOLATION)
  context.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()} (${message.location().url})`)
  })
  context.on("weberror", (error) => {
    problems.push(`uncaught: ${error.error().message}`)
  })
  context.on("request", (request: Request) => {
    if (!/^(data|blob):/.test(request.url())) requests.push(`${request.method()} ${request.url()}`)
  })
  context.on("page", (page) => {
    listening.push(watchWorkers(page, (text) => problems.push(text)).catch((error: unknown) => {
      // A page closed at once has no worker to miss. Any other page has to be watched.
      if (!page.isClosed()) throw error
    }))
    page.on("worker", (worker) => {
      worker.evaluate(() => {
        self.addEventListener("securitypolicyviolation", (event) => {
          console.error(`policy: ${event.effectiveDirective} blocked ${event.blockedURI}`)
        })
      }).catch(() => undefined)
    })
    page.on("websocket", (socket: WebSocket) => {
      sockets.push(socket.url())
    })
  })

  return {
    problems,
    requests,
    sockets,
    allowProblem: (pattern) => {
      allowed.push(pattern)
    },
    check: async () => {
      await Promise.all(listening)
      expect(problems.filter((problem) => !allowed.some((pattern) => pattern.test(problem))), "browser problems").toEqual([])
    },
  }
}
