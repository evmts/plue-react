// One read/write transaction per change. Two tabs can display the same pending
// request, but only one may settle it. No credentials or workspace IDs persist.
export function pendingState(id, change) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("smithers.examples.reviews", 1)
    open.onupgradeneeded = () => open.result.createObjectStore("reviews")
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction("reviews", change ? "readwrite" : "readonly")
      const store = tx.objectStore("reviews")
      const read = store.get(id)
      let state, error
      read.onsuccess = () => {
        state = read.result ?? {}
        if (!change) return
        try {
          state = change(state)
          store.put(state, id)
        } catch (cause) {
          error = cause
          tx.abort()
        }
      }
      tx.oncomplete = () => resolve(state)
      tx.onabort = () => reject(error ?? tx.error)
      db.close()
    }
  })
}
