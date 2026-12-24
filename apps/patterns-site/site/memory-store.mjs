// Values a Memory block saves in this browser. "This session" ends with the
// tab. Every other value expires on its own or stays until it is cleared.
const prefix = "smithers.flows.memory.v1/"
const id = (namespace, key) => prefix + namespace + "/" + key
const stores = () => [globalThis.sessionStorage, globalThis.localStorage]

export function browserMemory(now = Date.now) {
  function read(store, name) {
    const raw = store.getItem(name)
    if (!raw) return
    try {
      const saved = JSON.parse(raw)
      if (typeof saved?.value === "string" && Number.isFinite(saved.at) && (saved.expires === null || saved.expires > now())) return saved
    } catch { /* Remove a damaged value below. */ }
    store.removeItem(name)
  }
  const find = (namespace, key) => stores().map(store => read(store, id(namespace, key))).find(Boolean)
  const clear = (namespace, key) => { for (const store of stores()) store.removeItem(id(namespace, key)) }
  return {
    find, clear,
    get: (namespace, key) => find(namespace, key)?.value,
    set(namespace, key, value, retention) {
      const days = Number(retention)
      const [session, local] = stores(), store = retention === "session" ? session : local
      try {
        store.setItem(id(namespace, key), JSON.stringify({ value, at: now(), expires: days ? now() + days * 86400000 : null }))
      } catch { throw new Error("This browser could not save the value. Free some storage and run again.") }
      ;(store === session ? local : session).removeItem(id(namespace, key))
    }
  }
}
