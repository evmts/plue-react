import { createHash } from "node:crypto"
import { createHandler, makeAdmissionState } from "../../../../packages/smithers/build/infra/worker/protocol.ts"
import type { R2BucketBinding } from "../citc/ObjectStore.ts"

export interface Sql {
  exec(query: string, ...args: unknown[]): { toArray(): Record<string, unknown>[] }
}
export const digest = (value: string) => createHash("sha256").update(value).digest("hex")
const admission = makeAdmissionState()

// Only paid forks by the same person from the same source share build results.
// The host selects both namespaces. No guest-provided path selects a tenant.
export function workspaceCache(sql: Sql, blobs: R2BucketBinding) {
  sql.exec(`CREATE TABLE IF NOT EXISTS cloud_actions (
    workspace TEXT, digest TEXT, body TEXT, result TEXT, PRIMARY KEY(workspace,digest))`)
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
          // Retain the newest results. An evicted entry is a safe cache miss.
          sql.exec("DELETE FROM cloud_actions WHERE rowid IN (SELECT rowid FROM cloud_actions WHERE workspace=? ORDER BY rowid DESC LIMIT -1 OFFSET 255)", workspace)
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
        async has(hash) { return !!await blobs.head(content(hash)) },
        async put(hash, bytes) {
          if (await blobs.head(content(hash))) return "present"
          await blobs.put(content(hash), bytes)
          return "inserted"
        },
        async presentDigests(hashes) {
          const present = new Set<string>()
          for (let i = 0; i < hashes.length; i += 8) {
            await Promise.all(hashes.slice(i, i + 8).map(async hash => {
              if (await blobs.head(content(hash))) present.add(hash)
            }))
          }
          return present
        },
      },
    }, admission)(request)
  }
}
