/**
 * A local write lease, released by SQLite even on process death. Load the
 * Node driver only for file-backed stores.
 * @since 1.0.0
 */
export async function acquireHistoryLock(file: string): Promise<() => void> {
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(file + ".lock.sqlite")
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE")
    return () => db.close()
  } catch (error) {
    db.close()
    throw error
  }
}
