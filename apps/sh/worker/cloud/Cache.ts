import { createHash } from "node:crypto"
import { createHandler, makeAdmissionState } from "../../../../packages/smithers/build/infra/worker/protocol.ts"
import type { R2BucketBinding } from "../citc/ObjectStore.ts"

export interface Sql {
  exec(query: string, ...args: unknown[]): { toArray(): Record<string, unknown>[] }
}
export const digest = (value: string) => createHash("sha256").update(value).digest("hex")
const admission = makeAdmissionState()
const MAX_KNOWN_PRESENT = 4096

// Only paid forks by the same person from the same source share build results.
// The host selects both namespaces. No guest-provided path selects a tenant.
export function workspaceCache(sql: Sql, blobs: R2BucketBinding) {
  sql.exec(`CREATE TABLE IF NOT EXISTS cloud_actions (
    workspace TEXT, digest TEXT, body TEXT, result TEXT, PRIMARY KEY(workspace,digest));
    CREATE INDEX IF NOT EXISTS cloud_actions_workspace ON cloud_actions(workspace)`)
  const knownPresent = new Set<string>()
  const markPresent = (key: string) => {
    if (knownPresent.has(key)) return
    if (knownPresent.size >= MAX_KNOWN_PRESENT) {
      const oldest = knownPresent.values().next().value
      if (oldest !== undefined) knownPresent.delete(oldest)
    }
    knownPresent.add(key)
  }
  const blobExists = async (key: string): Promise<boolean> => {
    if (knownPresent.has(key)) return true
    if (await blobs.head(key)) {
      markPresent(key)
      return true
    }
    return false
  }

  return (workspace: string, tenant: string, tokenHash: string, request: Request) => {
    const content = (hash: string) => "cloud-cache/" + digest(tenant) + "/" + hash
    const row = (key: string) => sql.exec("SELECT body,result FROM cloud_actions WHERE workspace=? AND digest=?", workspace, key).toArray()[0]
    return createHandler({
      readTokenHash: digest("unused-read:" + tokenHash), writeTokenHash: tokenHash,
      actionCache: {
        async get(key) { return row(key)?.body as string ?? null },
        async put(key, entry) {
          if (entry.cobuildFence) return "fenced"
          const old = row(key)
          const result = digest(entry.resultJson)
          if (old) return old.result === result ? "identical" : "conflict"
          // Retain the newest results. Check indexed overflow before running a DELETE scan.
          const hasOverflow = sql.exec("SELECT 1 FROM cloud_actions WHERE workspace=? LIMIT 1 OFFSET 254", workspace).toArray().length > 0
          if (hasOverflow) {
            sql.exec("DELETE FROM cloud_actions WHERE rowid IN (SELECT rowid FROM cloud_actions WHERE workspace=? ORDER BY rowid DESC LIMIT -1 OFFSET 255)", workspace)
          }
          sql.exec("INSERT INTO cloud_actions VALUES (?,?,?,?)", workspace, key, entry.body, result)
          return "inserted"
        },
        async delete(key, fence) {
          if (fence || !row(key)) return false
          sql.exec("DELETE FROM cloud_actions WHERE workspace=? AND digest=?", workspace, key)
          return true
        },
      },
      contentStore: {
        async get(hash) {
          const object = await blobs.get(content(hash))
          return object ? { body: await object.arrayBuffer() } : null
        },
        async has(hash) { return blobExists(content(hash)) },
        async put(hash, bytes) {
          const key = content(hash)
          if (await blobExists(key)) return "present"
          await blobs.put(key, bytes)
          markPresent(key)
          return "inserted"
        },
        async presentDigests(hashes) {
          const present = new Set<string>()
          for (let i = 0; i < hashes.length; i += 8) {
            await Promise.all(hashes.slice(i, i + 8).map(async hash => {
              if (await blobExists(content(hash))) present.add(hash)
            }))
          }
          return present
        },
      },
    }, admission)(request)
  }
}
