import { type Match, type Remote, Snapshot } from "../src/snapshot.ts"

const get = <E extends HTMLElement>(id: string) => document.getElementById(id) as E
const word = get<HTMLInputElement>("word")
const remote: Remote = { url: `${location.origin}/repo`, fetch: (url, init) => fetch(url, init) }
const commits = (await (await fetch("/commits")).json()) as { old: string; head: string }

/** One saved snapshot, in IndexedDB. */
const store = async (mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest): Promise<unknown> => {
  const settle = (request: IDBRequest) =>
    new Promise<unknown>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  const open = indexedDB.open("port-4161", 1)
  open.onupgradeneeded = () => open.result.createObjectStore("snapshots")
  const database = (await settle(open)) as IDBDatabase
  try {
    return await settle(act(database.transaction("snapshots", mode).objectStore("snapshots")))
  } finally {
    database.close()
  }
}

const timed = async <A>(run: () => Promise<A> | A): Promise<[A, number]> => {
  const start = performance.now()
  const value = await run()
  return [value, performance.now() - start]
}
const show = (id: string, matches: ReadonlyArray<Match> | undefined, ms: number) => {
  get(`${id}-state`).textContent = matches === undefined
    ? "No answer"
    : `${matches.length} lines in ${ms.toFixed(1)} ms`
  get(id).replaceChildren(...(matches ?? []).slice(0, 200).map(({ line, path, text }) => {
    const item = document.createElement("li")
    item.textContent = `${path}:${line} ${text.trim()}`
    return item
  }))
}

let snapshot!: Snapshot
let latest = 0
const ask = async () => {
  const pattern = word.value
  const turn = ++latest
  if (pattern === "") return undefined
  const [local, localMs] = await timed(() => snapshot.search({ pattern }).matches)
  show("snapshot", local, localMs)
  const [served, servedMs] = await timed(async () => {
    const response = await fetch(`/grep?${new URLSearchParams({ ref: snapshot.commit, pattern })}`)
    return response.ok ? ((await response.json()) as Array<Match>) : undefined
  })
  if (turn === latest) show("grep", served, servedMs)
  return { local, localMs, served, servedMs }
}
const state = (text: string) => get("state").textContent = `${snapshot.files.length} files. ${text}`

const start = async () => {
  const saved = (await store("readonly", (s) => s.get("repo"))) as Uint8Array | undefined
  if (saved !== undefined) {
    const [loaded, ms] = await timed(() => Snapshot.load(saved).catch(() => undefined))
    if (loaded !== undefined) {
      snapshot = loaded
      state(`Opened from this device in ${ms.toFixed(0)} ms.`)
      return { from: "device", ms }
    }
  }
  const [cloned, ms] = await timed(() => Snapshot.clone(remote, commits.old))
  snapshot = cloned
  state(`Fetched ${(cloned.packBytes / 1e6).toFixed(1)} MB in ${ms.toFixed(0)} ms.`)
  const bytes = await cloned.save()
  await store("readwrite", (s) => s.put(bytes, "repo"))
  return { from: "network", ms }
}
const move = async () => {
  const [moved, ms] = await timed(() => snapshot.update(remote, commits.head))
  const bytes = moved === snapshot ? 0 : moved.packBytes
  snapshot = moved
  state(`Moved to ${moved.commit.slice(0, 7)}: ${(bytes / 1e3).toFixed(0)} KB in ${ms.toFixed(0)} ms.`)
  await ask()
  return { ms, bytes }
}
const cut = (refuse: boolean) => fetch(`/provider?refuse=${refuse}`)

word.addEventListener("input", () => void ask())
get<HTMLFormElement>("form").addEventListener("submit", (event) => event.preventDefault())
get<HTMLInputElement>("cut").addEventListener("change", async (event) => {
  await cut((event.target as HTMLInputElement).checked)
  await ask()
})
get("move").addEventListener("click", () => void move().catch(() => state("Couldn't move. Still searchable.")))

const started = await start()

// ?auto=<word> types the word, cuts the provider off, moves to the new commit, reloads, and reports what happened.
const auto = new URLSearchParams(location.search).get("auto")
if (auto !== null) {
  const report: Record<string, unknown> = { start: started, files: snapshot.files.length }
  const letters = []
  for (let length = 3; length <= auto.length; length++) {
    word.value = auto.slice(0, length)
    const { local, localMs, served, servedMs } = (await ask())!
    letters.push({
      pattern: word.value,
      snapshotMs: +localMs.toFixed(2),
      grepMs: +servedMs.toFixed(1),
      lines: local.length,
      same: JSON.stringify(local) === JSON.stringify(served)
    })
  }
  report["letters"] = letters
  if (started.from === "network") {
    await cut(true)
    const alone = (await ask())!
    report["providerUnavailable"] = { snapshotLines: alone.local.length, grep: alone.served ?? "no answer" }
    report["moveWhileUnavailable"] = await move().then(() => "moved", (error: { code: string }) => error.code)
    await cut(false)
    report["move"] = await move()
    const moved = (await ask())!
    report["sameAfterMove"] = JSON.stringify(moved.local) === JSON.stringify(moved.served)
  }
  await fetch("/report", { method: "POST", body: JSON.stringify(report) })
  if (started.from === "network") location.reload()
  else document.title = "done"
}
