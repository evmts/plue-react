/** The tab every arm uses: the real `BrowserEngine` over this arm's worker, and what each arm needs to read its files. */
import { BrowserEngine, TabChannel } from "@smthrs/platform-browser"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Stream from "effect/Stream"
import * as Tabs from "../../src/Tabs.ts"
import { Task } from "./flows.ts"
import { mount } from "./zenfs.ts"

const parameters = new URLSearchParams(location.search)
const name = `port-4414-${parameters.get("trial")}`
const phases: Array<{ readonly point: string; readonly index: number; readonly at: number }> = []
new BroadcastChannel(`${name}-phase`).onmessage = (event) => phases.push({ ...event.data, at: performance.now() })

const runtime = ManagedRuntime.make(Layer.merge(
  BrowserEngine.layer({
    name,
    worker: () => new Worker(`/worker-${parameters.get("arm")}.js${location.search}`, { type: "module" })
  }),
  Tabs.layer({ name }).pipe(Layer.provide(TabChannel.layer))
))
void runtime.runPromise(BrowserEngine.BrowserEngine)
const engine = <A, E>(f: (engine: BrowserEngine.Service) => Effect.Effect<A, E>) =>
  runtime.runPromise(Effect.flatMap(BrowserEngine.BrowserEngine, f))

/** This tab's own view of the files: today a ZenFS mount of the same store, otherwise the leader's, through the tab client. */
let opened: Promise<FileSystem.FileSystem> | undefined
const files = () =>
  opened ??= parameters.get("arm") === "today"
    ? Effect.runPromise(Effect.map(mount, ({ fs }) => fs))
    : runtime.runPromise(Effect.map(Tabs.WorkspaceTab, (tab) => tab.files))

/** Every file under `/repo`, by path. */
const dump = async (): Promise<Record<string, string>> => {
  const fs = await files()
  return Effect.runPromise(Effect.gen(function*() {
    const found: Record<string, string> = {}
    for (const name of yield* fs.readDirectory("/repo", { recursive: true })) {
      const path = `/repo/${name}`
      if ((yield* fs.stat(path)).type === "File") found[path] = yield* fs.readFileString(path)
    }
    return found
  }))
}

const bench = new BroadcastChannel(`${name}-bench`)
let asked = 0
/** Has the leader's worker write `list`, and answers how long it took there. */
const inWorker = (list: ReadonlyArray<readonly [string, string]>): Promise<number> =>
  new Promise((done) => {
    const id = `${performance.now()}-${++asked}`
    const heard = ({ data }: MessageEvent) => {
      if (data.done !== id) return
      bench.removeEventListener("message", heard)
      done(data.ms)
    }
    bench.addEventListener("message", heard)
    bench.postMessage({ id, files: list })
  })

const using = async <A>(f: (fs: FileSystem.FileSystem) => Effect.Effect<A, unknown>): Promise<A> =>
  Effect.runPromise(f(await files()) as Effect.Effect<A>)

Object.assign(globalThis, {
  harness: {
    phases,
    dump,
    inWorker,
    read: (path: string) => using((fs) => fs.readFileString(path)),
    list: (path: string) => using((fs) => fs.readDirectory(path)),
    write: (path: string, text: string) => using((fs) => fs.writeFileString(path, text)),
    append: (path: string, text: string) => using((fs) => fs.writeFileString(path, text, { flag: "a" })),
    makeDirectory: (path: string) => using((fs) => fs.makeDirectory(path, { recursive: true })),
    /** Records every change this tab is told of under `path`, when its file system can watch at all. */
    watch: (path: string) => {
      const heard: Array<{ readonly tag: string; readonly path: string; readonly at: number }> = []
      const refused: Array<string> = []
      void using((fs) =>
        Stream.runForEach(fs.watch(path, { recursive: true }), (event) =>
          Effect.sync(() => heard.push({ tag: event._tag, path: event.path, at: Date.now() })))
      ).catch((error) => refused.push(String(error)))
      return Object.assign(globalThis, { heard, refused }) && undefined
    },
    log: (seq: number) => runtime.runPromise(Effect.flatMap(Tabs.WorkspaceTab, (tab) => tab.log(seq))),
    rewind: (seq: number) => runtime.runPromise(Effect.flatMap(Tabs.WorkspaceTab, (tab) => tab.rewind(seq))),
    start: (executionId: string, steps: number) => engine((e) => e.start(Task, { executionId, payload: { steps } })),
    unavailable: () => engine((e) => e.unavailable).then((failure) => String(failure)),
    result: (executionId: string) =>
      engine((e) => e.result(Task, executionId)).then((exit) =>
        Exit.isSuccess(exit) ? { ok: true, value: exit.value } : { ok: false, value: String(exit.cause) }
      )
  }
})
