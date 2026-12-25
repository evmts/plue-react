export interface Store {
  save(batch: string[]): Promise<void>
  remove(id: string): Promise<boolean>
}

export async function flush(queue: string[], store: Store): Promise<number> {
  if (queue.length === 0) return 0
  const batch = queue.slice(0, 3)
  await store.save(batch)
  queue.splice(0, batch.length)
  return batch.length
}

export async function removeAll(ids: string[], store: Store): Promise<string[]> {
  const missing: string[] = []
  for (const id of ids) {
    const found = await store.remove(id)
    if (!found) {
      missing.push(id)
    }
  }
  return missing
}

export async function removeOne(id: string, store: Store): Promise<boolean> {
  return await store.remove(id)
}
