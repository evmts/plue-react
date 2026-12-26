/**
 * Runs the Worker in local workerd through Miniflare. Nothing leaves this
 * machine: the `Request.cf` download and telemetry are off.
 */
import { build } from "esbuild"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, URL } from "node:url"
import { gzipSync } from "node:zlib"

process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false"
const { Miniflare } = await import("miniflare")

const root = fileURLToPath(new URL("..", import.meta.url))

export const bundle = async (entry = "src/worker.ts") => {
  const result = await build({
    entryPoints: [join(root, entry)],
    bundle: true,
    write: false,
    minify: true,
    keepNames: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    external: ["node:*", "cloudflare:*"],
    metafile: true,
    logLevel: "silent"
  })
  const code = result.outputFiles[0]!.text
  return { code, bytes: Buffer.byteLength(code), gzip: gzipSync(code, { level: 9 }).byteLength, metafile: result.metafile! }
}

export interface Options {
  readonly databaseUrl?: string
  readonly schema?: string
  /** Where object storage lives, to start again over it. Miniflare uses and removes its own directory unless given. */
  readonly persist?: string
  readonly entry?: string
  readonly verbose?: boolean
}

/** The hosts of `src/worker.ts`, by binding. */
export type Host = "shared" | "isolated" | "tree" | "federated"

export interface Result {
  readonly status: string
  readonly value?: unknown
  readonly failure?: string
}

export interface Size {
  readonly bytes: number
  readonly rowsWritten: number
  readonly rowsRead: number
  readonly alarms: number
  readonly retried: ReadonlyArray<string>
}

export interface Branch {
  readonly id: string
  readonly flow: string
  readonly status: string
  readonly children: ReadonlyArray<Branch>
}

export interface Faults {
  readonly abortStep: string | null
  readonly hopMs: number
  readonly loseCall: number
  readonly loseAck: number
  readonly repeat: number
  readonly seed: number
  readonly ignoreAnswers: boolean
}

export interface StepRecord {
  readonly id: string
  readonly object: string
  readonly at: number
}

export type Cluster = Awaited<ReturnType<typeof start>>

/** A new directory for object storage that must outlive one cluster. */
export const storageDirectory = (): string => mkdtempSync(join(tmpdir(), "port-4416-objects-"))

export const start = async (options: Options = {}) => {
  const { code } = await bundle(options.entry)
  const classes = { SHARED: "Shared", ISOLATED: "Isolated", TREE: "TreeObject", FEDERATED: "Federated" }
  const worker = new Miniflare({
    cf: false,
    telemetry: { enabled: false },
    ...(options.persist === undefined ? {} : { resourcePersistencePath: options.persist }),
    handleStructuredLogs: (entry) => {
      if (options.verbose) console.error(entry.message)
    },
    workers: [{
      config: {
        name: "trees",
        compatibilityDate: "2026-10-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: code } } },
        env: {
          DATABASE_URL: { type: "text", value: options.databaseUrl ?? "" },
          SCHEMA: { type: "text", value: options.schema ?? "smithers_flows" },
          ...Object.fromEntries(Object.entries(classes).map(([binding, exportName]) => [
            binding,
            { type: "durable-object" as const, worker: "trees", exportName }
          ]))
        },
        exports: Object.fromEntries(Object.values(classes).map((name) => [
          name,
          { type: "durable-object" as const, storage: "sqlite" as const }
        ]))
      }
    }]
  })
  await worker.ready
  const call = async (path: string, init?: { readonly method?: string; readonly body?: unknown }) => {
    const response = await worker.dispatchFetch(`http://trees/${path}`, {
      method: init?.method ?? "GET",
      ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) })
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`${path} answered ${response.status}: ${text.slice(0, 2_000)}`)
    return text === "" ? undefined : JSON.parse(text)
  }
  const at = (host: string, id: string) => `${host}/${encodeURIComponent(id)}`
  return {
    call,
    begin: (host: Host, id: string, flow: string, payload: object) =>
      call(`begin/${at(host, id)}`, { method: "POST", body: { flow, payload } }),
    /** Waits for the root to settle. Its object may be reset while we wait, which ends the call: ask again. */
    finished: async (host: Host, id: string): Promise<{ readonly _tag: string }> => {
      for (let attempt = 0;; attempt++) {
        try {
          return await call(`finished/${at(host, id)}`)
        } catch (cause) {
          if (attempt === 20) throw cause
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
    },
    /** How `of`, or the root itself, stands in the store that `id`'s object reads. */
    result: (host: Host, id: string, of?: string): Promise<Result | null> =>
      call(`result/${at(host, id)}${of === undefined ? "" : `?of=${encodeURIComponent(of)}`}`),
    size: (host: Host, id: string): Promise<Size> => call(`size/${at(host, id)}`),
    walk: (id: string): Promise<Branch> => call(`walk/${at("federated", id)}`),
    cancel: (host: Host, id: string, of?: string) =>
      call(`cancel/${at(host, id)}${of === undefined ? "" : `?of=${encodeURIComponent(of)}`}`, { method: "POST" }),
    ledger: (clear = false): Promise<{ readonly steps: ReadonlyArray<StepRecord>; readonly calls: Record<string, number> }> =>
      call("ledger", { method: clear ? "DELETE" : "GET" }),
    faults: (next: Partial<Faults>): Promise<Faults> => call("faults", { method: "POST", body: next }),
    stop: () => worker.dispose()
  }
}

/** `promise`, or `undefined` once `ms` have passed. */
export const within = async <A>(promise: Promise<A>, ms: number): Promise<A | undefined> => {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([promise, new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms)
    })])
  } finally {
    clearTimeout(timer)
  }
}
