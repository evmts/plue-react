// This page only. Steps have no durable ID, so a copied or reloaded draft
// must opt in again even when the names and positions match.
export function createInbox() {
  const subscriptions = new WeakSet()
  const items = []
  return {
    subscribed: step => subscriptions.has(step),
    subscribe(step, enabled) {
      if (enabled) subscriptions.add(step)
      else subscriptions.delete(step)
    },
    record(flow, step, text, mode, decision) {
      if (!decision && !subscriptions.has(step)) return
      const value = String(text ?? "")
      items.unshift({
        workflow: flow.name, name: step.name, mode, decision,
        output: value.length > 12000 ? value.slice(0, 12000) + "… (truncated)" : value
      })
      if (items.length > 50) items.pop()
    },
    list: () => items.slice(),
    clear() { items.length = 0 }
  }
}
