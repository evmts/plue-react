import { Effect } from "effect"
import { ChangesetConflictError, SandboxNotFoundError } from "../src/protocol/Errors.ts"
import { reconcileChangesetMerge } from "./ChangesetReconciliation.ts"
import { type Changeset, repoSlug, type Sandbox } from "../src/protocol/Schemas.ts"
import { HubCore, type HubStore, type UserUsageCounters, utcDayStartMs } from "./HubCore.ts"
import { sourceRequestKey } from "./RepositoryAdmission.ts"

interface SqlCursor {
  toArray(): Array<Record<string, unknown>>
}

interface DoSqlStorage {
  exec(query: string, ...bindings: Array<unknown>): SqlCursor
}

const dayKeyOf = (now: number): string => new Date(now).toISOString().slice(0, 10)

const sandboxColumns = (sb: Sandbox) => ({
  kind: sb.kind,
  ownerId: sb.ownerId,
  repoSlug: sb.repo ? repoSlug(sb.repo.org, sb.repo.repo) : "",
  branch: sb.branch,
  isMain: sb.isMain ? 1 : 0,
  status: sb.status,
  isCloud: sb.id.startsWith("cloud-") ? 1 : 0,
})

/** A successful explicit Add publishes admission together with the source receipt. */
export const operatorAddedRepository = (sql: DoSqlStorage) => (slug: string): string | undefined => {
  const [row] = sql.exec(
    `SELECT json_extract(value, '$.input.actorLogin') AS operator FROM changeset_flow_journal
       WHERE key = ? AND json_extract(value, '$.state') = 'ready' AND json_extract(value, '$.operatorAdded') = 1
       AND json_extract(value, '$.receipt.canonicalRepo') = ? AND json_extract(value, '$.receipt.repoId') = ?`,
    sourceRequestKey(slug), slug, slug,
  ).toArray()
  return typeof row?.["operator"] === "string" ? row["operator"] : undefined
}

/**
 * Durable Object SQLite-backed HubStore for Cloudflare Workers.
 * Keeps sandboxes, commits, stacked changesets, and daily user quotas durable with zero external DB setup.
 */
export const makeDurableObjectHubStore = (sql: DoSqlStorage, transactionSync?: <A>(body: () => A) => A): HubStore => {
  if (!sql || typeof sql.exec !== "function") {
    throw new Error("DurableObject raw SQLite storage is unavailable (missing sql.exec)")
  }
  const probe = sql.exec("SELECT 1 AS ok")
  if (!probe || typeof probe.toArray !== "function") {
    throw new Error(
      "DurableObject sql.exec did not return a synchronous SqlCursor (pass state.storage.sql.raw, not Alchemy's Effect wrapper)",
    )
  }
  probe.toArray()

  sql.exec(`
    CREATE TABLE IF NOT EXISTS changeset_flow_journal (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sandboxes (
      id TEXT PRIMARY KEY,
      json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      kind TEXT,
      owner_id TEXT,
      repo_slug TEXT,
      branch TEXT,
      is_main INTEGER,
      status TEXT,
      is_cloud INTEGER,
      compute_accrued_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS changesets (
      id TEXT PRIMARY KEY,
      repo_key TEXT NOT NULL,
      stack_index INTEGER NOT NULL,
      json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_usage (
      user_id TEXT NOT NULL,
      day_key TEXT NOT NULL,
      forks_today INTEGER NOT NULL,
      compute_minutes_today INTEGER NOT NULL,
      PRIMARY KEY (user_id, day_key)
    );
  `).toArray()

  const tableInfo = sql.exec("PRAGMA table_info(sandboxes)").toArray()
  if (tableInfo.length > 0) {
    const existingCols = new Set(tableInfo.map((col) => String(col["name"])))
    const requiredCols: ReadonlyArray<readonly [string, string]> = [
      ["kind", "TEXT"],
      ["owner_id", "TEXT"],
      ["repo_slug", "TEXT"],
      ["branch", "TEXT"],
      ["is_main", "INTEGER"],
      ["status", "TEXT"],
      ["is_cloud", "INTEGER"],
      ["compute_accrued_at", "INTEGER"],
    ]
    let addedCols = false
    for (const [col, colType] of requiredCols) {
      if (!existingCols.has(col)) {
        sql.exec(`ALTER TABLE sandboxes ADD COLUMN ${col} ${colType}`).toArray()
        addedCols = true
      }
    }
    if (addedCols) {
      sql.exec(`
        UPDATE sandboxes SET
          kind = json_extract(json, '$.kind'),
          owner_id = json_extract(json, '$.ownerId'),
          repo_slug = CASE
            WHEN json_extract(json, '$.repo') IS NOT NULL
            THEN lower(json_extract(json, '$.repo.org') || '/' || json_extract(json, '$.repo.repo'))
            ELSE ''
          END,
          branch = json_extract(json, '$.branch'),
          is_main = CASE WHEN json_extract(json, '$.isMain') = 1 THEN 1 ELSE 0 END,
          status = json_extract(json, '$.status'),
          is_cloud = CASE WHEN id LIKE 'cloud-%' THEN 1 ELSE 0 END,
          compute_accrued_at = updated_at
        WHERE status IS NULL
      `).toArray()
    }
    sql.exec("CREATE INDEX IF NOT EXISTS idx_sandboxes_visible ON sandboxes (status, is_main DESC, updated_at DESC)").toArray()
    sql.exec("CREATE INDEX IF NOT EXISTS idx_sandboxes_owner_active ON sandboxes (owner_id, is_main, status)").toArray()
    sql.exec("CREATE INDEX IF NOT EXISTS idx_sandboxes_open_empty ON sandboxes (kind, owner_id, is_cloud, status, updated_at DESC)").toArray()
    sql.exec("CREATE INDEX IF NOT EXISTS idx_sandboxes_open_repo ON sandboxes (kind, repo_slug, is_cloud, is_main, branch, status)").toArray()
  }

  const runAtomic = <A>(body: () => A): A => (transactionSync ? transactionSync(body) : body())

  const getUsageSync = (userId: string, dayKey: string): UserUsageCounters => {
    const rows = sql
      .exec(
        "SELECT forks_today, compute_minutes_today FROM user_usage WHERE user_id = ? AND day_key = ?",
        userId,
        dayKey,
      )
      .toArray()
    if (!rows[0]) return { forksToday: 0, computeMinutesToday: 0, dayKey }
    return {
      forksToday: Number(rows[0]["forks_today"] ?? 0),
      computeMinutesToday: Number(rows[0]["compute_minutes_today"] ?? 0),
      dayKey,
    } satisfies UserUsageCounters
  }

  const addComputeMinutesSync = (userId: string, dayKey: string, minutes: number): void => {
    if (minutes <= 0) return
    sql.exec(
      `INSERT INTO user_usage (user_id, day_key, forks_today, compute_minutes_today)
       VALUES (?, ?, 0, ?)
       ON CONFLICT(user_id, day_key) DO UPDATE SET
         compute_minutes_today = user_usage.compute_minutes_today + excluded.compute_minutes_today`,
      userId,
      dayKey,
      minutes,
    )
  }

  const accrueRowComputeSync = (
    row: { readonly id: string; readonly ownerId: string; readonly lastAt: number },
    nowMs: number,
    stopped: boolean,
  ): void => {
    const dayKey = dayKeyOf(nowMs)
    const dayStart = utcDayStartMs(nowMs)
    const start = Math.max(row.lastAt, dayStart)
    const elapsedMs = Math.max(0, nowMs - start)
    const minutes = stopped ? (elapsedMs >= 1000 ? Math.ceil(elapsedMs / 60_000) : 0) : Math.floor(elapsedMs / 60_000)
    if (stopped) {
      addComputeMinutesSync(row.ownerId, dayKey, minutes)
      sql.exec("UPDATE sandboxes SET compute_accrued_at = ? WHERE id = ?", nowMs, row.id)
    } else if (minutes >= 1) {
      addComputeMinutesSync(row.ownerId, dayKey, minutes)
      sql.exec("UPDATE sandboxes SET compute_accrued_at = ? WHERE id = ?", start + minutes * 60_000, row.id)
    }
  }

  return {
    ping: () =>
      Effect.sync(() => {
        sql.exec("SELECT 1 AS ok").toArray()
      }),
    listSandboxes: () =>
      Effect.sync(() => {
        const rows = sql.exec("SELECT json FROM sandboxes ORDER BY updated_at DESC").toArray()
        return rows.map((r) => JSON.parse(String(r["json"])) as Sandbox)
      }),
    listVisibleSandboxes: (query) =>
      Effect.sync(() => {
        const clauses = ["status != 'stopped'", "(is_cloud = 0 OR owner_id = ?)"]
        const params: Array<unknown> = [query.userId]
        if (query.kind !== undefined) {
          clauses.push("kind = ?")
          params.push(query.kind)
        }
        if (query.repoSlug !== undefined) {
          clauses.push("repo_slug = ?")
          params.push(query.repoSlug)
        } else if (!query.isMaintainer) {
          clauses.push("(kind != 'empty' OR owner_id = ?)")
          params.push(query.userId)
        }
        const rows = sql
          .exec(
            `SELECT json FROM sandboxes WHERE ${clauses.join(" AND ")} ORDER BY is_main DESC, updated_at DESC`,
            ...params,
          )
          .toArray()
        return rows.map((r) => JSON.parse(String(r["json"])) as Sandbox)
      }),
    countActiveSandboxesForUser: (userId, isRepoApproved) =>
      Effect.sync(() => {
        const rows = sql
          .exec(
            "SELECT repo_slug FROM sandboxes WHERE owner_id = ? AND is_main = 0 AND status NOT IN ('stopped', 'recovery-required')",
            userId,
          )
          .toArray()
        let count = 0
        for (const r of rows) {
          const slug = String(r["repo_slug"] ?? "")
          if (slug === "") {
            count += 1
          } else {
            const parts = slug.split("/")
            if (parts.length === 2 && isRepoApproved(parts[0]!, parts[1]!)) count += 1
          }
        }
        return count
      }),
    countGlobalActiveSandboxes: () =>
      Effect.sync(() => {
        const rows = sql
          .exec(
            "SELECT COUNT(*) AS n FROM sandboxes WHERE is_main = 0 AND status NOT IN ('stopped', 'stopping', 'recovery-required')",
          )
          .toArray()
        return Number(rows[0]?.["n"] ?? 0)
      }),
    findActiveEmptySandbox: (ownerId) =>
      Effect.sync(() => {
        const rows = sql
          .exec(
            "SELECT json FROM sandboxes WHERE kind = 'empty' AND owner_id = ? AND is_cloud = 0 AND status NOT IN ('stopped', 'stopping', 'recovery-required') ORDER BY updated_at DESC LIMIT 1",
            ownerId,
          )
          .toArray()
        return rows[0] ? (JSON.parse(String(rows[0]["json"])) as Sandbox) : null
      }),
    findActiveRepoSandbox: (slug, isMain, branch) =>
      Effect.sync(() => {
        const rows = isMain
          ? sql
              .exec(
                "SELECT json FROM sandboxes WHERE kind = 'repo' AND repo_slug = ? AND is_cloud = 0 AND is_main = 1 AND status NOT IN ('stopped', 'stopping', 'recovery-required') LIMIT 1",
                slug,
              )
              .toArray()
          : sql
              .exec(
                "SELECT json FROM sandboxes WHERE kind = 'repo' AND repo_slug = ? AND is_cloud = 0 AND is_main = 0 AND branch = ? AND status NOT IN ('stopped', 'stopping', 'recovery-required') LIMIT 1",
                slug,
                branch ?? "",
              )
              .toArray()
        return rows[0] ? (JSON.parse(String(rows[0]["json"])) as Sandbox) : null
      }),
    accrueUserCompute: (userId, nowMs) =>
      Effect.sync(() =>
        runAtomic(() => {
          const rows = sql
            .exec(
              "SELECT id, COALESCE(compute_accrued_at, updated_at) AS last_at FROM sandboxes WHERE owner_id = ? AND is_main = 0 AND is_cloud = 0 AND status IN ('starting', 'ready', 'stopping')",
              userId,
            )
            .toArray()
          for (const r of rows) {
            accrueRowComputeSync({ id: String(r["id"]), ownerId: userId, lastAt: Number(r["last_at"] ?? nowMs) }, nowMs, false)
          }
          return getUsageSync(userId, dayKeyOf(nowMs))
        }),
      ),
    accrueSandboxCompute: (sandboxId, nowMs, stopped) =>
      Effect.sync(() =>
        runAtomic(() => {
          const rows = sql
            .exec(
              "SELECT id, owner_id, is_main, is_cloud, status, COALESCE(compute_accrued_at, updated_at) AS last_at FROM sandboxes WHERE id = ?",
              sandboxId,
            )
            .toArray()
          const row = rows[0]
          if (!row) return
          if (Number(row["is_main"] ?? 0) === 1 || Number(row["is_cloud"] ?? 0) === 1) return
          const status = String(row["status"] ?? "")
          if (!stopped && status !== "starting" && status !== "ready" && status !== "stopping") return
          accrueRowComputeSync(
            { id: String(row["id"]), ownerId: String(row["owner_id"]), lastAt: Number(row["last_at"] ?? nowMs) },
            nowMs,
            stopped,
          )
        }),
      ),
    getSandbox: (id) =>
      Effect.sync(() => {
        const rows = sql.exec("SELECT json FROM sandboxes WHERE id = ?", id).toArray()
        return rows[0] ? (JSON.parse(String(rows[0]["json"])) as Sandbox) : null
      }),
    saveSandbox: (sb) =>
      Effect.sync(() => {
        const cols = sandboxColumns(sb)
        sql.exec(
          `INSERT INTO sandboxes (id, json, updated_at, kind, owner_id, repo_slug, branch, is_main, status, is_cloud, compute_accrued_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             json = excluded.json,
             updated_at = excluded.updated_at,
             kind = excluded.kind,
             owner_id = excluded.owner_id,
             repo_slug = excluded.repo_slug,
             branch = excluded.branch,
             is_main = excluded.is_main,
             status = excluded.status,
             is_cloud = excluded.is_cloud,
             compute_accrued_at = COALESCE(sandboxes.compute_accrued_at, excluded.compute_accrued_at)`,
          sb.id,
          JSON.stringify(sb),
          sb.updatedAt,
          cols.kind,
          cols.ownerId,
          cols.repoSlug,
          cols.branch,
          cols.isMain,
          cols.status,
          cols.isCloud,
          sb.updatedAt,
        )
      }),
    insertSandboxIfAbsent: (sandbox) => Effect.sync(() => {
      const cols = sandboxColumns(sandbox)
      sql.exec(
        "INSERT OR IGNORE INTO sandboxes (id, json, updated_at, kind, owner_id, repo_slug, branch, is_main, status, is_cloud, compute_accrued_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        sandbox.id,
        JSON.stringify(sandbox),
        sandbox.updatedAt,
        cols.kind,
        cols.ownerId,
        cols.repoSlug,
        cols.branch,
        cols.isMain,
        cols.status,
        cols.isCloud,
        sandbox.updatedAt,
      )
      const row = sql.exec("SELECT json FROM sandboxes WHERE id = ?", sandbox.id).toArray()[0]
      if (!row) throw new Error("Sandbox insertion did not produce a row")
      return JSON.parse(String(row["json"])) as Sandbox
    }),
    modifySandbox: (id, update) => Effect.try({
      try: () => {
        const rows = sql.exec("SELECT json FROM sandboxes WHERE id = ?", id).toArray()
        if (!rows[0]) throw new SandboxNotFoundError({ sandboxId: id })
        const next = update(JSON.parse(String(rows[0]["json"])) as Sandbox)
        const cols = sandboxColumns(next)
        sql.exec(
          "UPDATE sandboxes SET json = ?, updated_at = ?, kind = ?, owner_id = ?, repo_slug = ?, branch = ?, is_main = ?, status = ?, is_cloud = ? WHERE id = ?",
          JSON.stringify(next),
          next.updatedAt,
          cols.kind,
          cols.ownerId,
          cols.repoSlug,
          cols.branch,
          cols.isMain,
          cols.status,
          cols.isCloud,
          id,
        )
        return next
      }, catch: (error) => error instanceof SandboxNotFoundError || error instanceof ChangesetConflictError ? error : new ChangesetConflictError({ message: "Sandbox changed." }),
    }),
    listChangesets: (repoKey) =>
      Effect.sync(() => {
        const rows = repoKey
          ? sql
              .exec(
                "SELECT json FROM changesets WHERE repo_key = ? ORDER BY stack_index ASC, created_at ASC",
                repoKey.toLowerCase(),
              )
              .toArray()
          : sql
              .exec("SELECT json FROM changesets ORDER BY stack_index ASC, created_at ASC")
              .toArray()
        return rows.map((r) => JSON.parse(String(r["json"])) as Changeset)
      }),
    getChangeset: (id) =>
      Effect.sync(() => {
        const rows = sql.exec("SELECT json FROM changesets WHERE id = ?", id).toArray()
        return rows[0] ? (JSON.parse(String(rows[0]["json"])) as Changeset) : null
      }),
    saveChangeset: (cs) =>
      Effect.sync(() => {
        const repoKey = `${cs.repo.org.toLowerCase()}/${cs.repo.repo.toLowerCase()}`
        sql.exec(
          "INSERT OR REPLACE INTO changesets (id, repo_key, stack_index, json, created_at) VALUES (?, ?, ?, ?, ?)",
          cs.id,
          repoKey,
          cs.stackIndex,
          JSON.stringify(cs),
          cs.createdAt,
        )
      }),
    compareAndSwapChangeset: (id, expected, next, runnableSandboxId) => Effect.sync(() => {
      if (expected === null) {
        const repoKey = `${next.repo.org}/${next.repo.repo}`.toLowerCase()
        if (runnableSandboxId === undefined) sql.exec("INSERT OR IGNORE INTO changesets (id, repo_key, stack_index, json, created_at) VALUES (?, ?, ?, ?, ?)", id, repoKey, next.stackIndex, JSON.stringify(next), next.createdAt)
        else sql.exec("INSERT OR IGNORE INTO changesets (id, repo_key, stack_index, json, created_at) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM sandboxes WHERE id = ? AND status NOT IN ('stopping', 'stopped', 'recovery-required'))", id, repoKey, next.stackIndex, JSON.stringify(next), next.createdAt, runnableSandboxId)
      } else if (runnableSandboxId === undefined) sql.exec("UPDATE changesets SET json = ? WHERE id = ? AND json = ?", JSON.stringify(next), id, JSON.stringify(expected))
      else sql.exec("UPDATE changesets SET json = ? WHERE id = ? AND json = ? AND EXISTS (SELECT 1 FROM sandboxes WHERE id = ? AND status NOT IN ('stopping', 'stopped', 'recovery-required'))", JSON.stringify(next), id, JSON.stringify(expected), runnableSandboxId)
      return Number(sql.exec("SELECT changes() AS n").toArray()[0]?.["n"] ?? 0) === 1
    }),
    reconcileMerge: (input) => Effect.try({
      try: () => {
        if (!transactionSync) throw new ChangesetConflictError({ message: "Atomic merge reconciliation is unavailable." })
        return transactionSync(() => {
          const csRows = sql.exec("SELECT json FROM changesets WHERE id = ?", input.changesetId).toArray()
          const mainRows = sql.exec("SELECT json FROM sandboxes WHERE id = ?", input.mainSandboxId).toArray()
          const projected = reconcileChangesetMerge(
            csRows[0] ? JSON.parse(String(csRows[0]["json"])) as Changeset : null,
            mainRows[0] ? JSON.parse(String(mainRows[0]["json"])) as Sandbox : null, input,
          )
          const mainCols = sandboxColumns(projected.mainSandbox)
          sql.exec("UPDATE changesets SET json = ? WHERE id = ?", JSON.stringify(projected.changeset), projected.changeset.id)
          sql.exec(
            "UPDATE sandboxes SET json = ?, updated_at = ?, kind = ?, owner_id = ?, repo_slug = ?, branch = ?, is_main = ?, status = ?, is_cloud = ? WHERE id = ?",
            JSON.stringify(projected.mainSandbox),
            projected.mainSandbox.updatedAt,
            mainCols.kind,
            mainCols.ownerId,
            mainCols.repoSlug,
            mainCols.branch,
            mainCols.isMain,
            mainCols.status,
            mainCols.isCloud,
            projected.mainSandbox.id,
          )
          const repoKey = `${projected.changeset.repo.org}/${projected.changeset.repo.repo}`.toLowerCase()
          for (const row of sql.exec("SELECT json FROM changesets WHERE repo_key = ?", repoKey).toArray()) {
            const child = JSON.parse(String(row["json"])) as Changeset
            if (child.parentChangesetId === projected.changeset.id && child.status === "open") {
              sql.exec("UPDATE changesets SET json = ? WHERE id = ?", JSON.stringify({ ...child, baseBranch: projected.changeset.repo.defaultBranch }), child.id)
            }
          }
          return projected
        })
      }, catch: (error) => error instanceof ChangesetConflictError ? error : new ChangesetConflictError({ message: "Could not reconcile storage landing." }),
    }),
    journal: {
      get: (key) => Effect.sync(() => {
        const rows = sql.exec("SELECT value FROM changeset_flow_journal WHERE key = ?", key).toArray()
        return rows[0] ? String(rows[0]["value"]) : null
      }),
      put: (key, value) => Effect.sync(() => { sql.exec("INSERT OR REPLACE INTO changeset_flow_journal (key,value) VALUES (?,?)", key, value) }),
      compareAndSwap: (key, expected, value) => Effect.sync(() => {
        if (expected === null) sql.exec("INSERT OR IGNORE INTO changeset_flow_journal (key,value) VALUES (?,?)", key, value)
        else sql.exec("UPDATE changeset_flow_journal SET value = ? WHERE key = ? AND value = ?", value, key, expected)
        // This synchronous statement is in the same input gate as the mutation.
        const changed = sql.exec("SELECT changes() AS n").toArray()[0]
        return Number(changed?.["n"] ?? 0) === 1
      }),
    },
    getUsage: (userId, dayKey) => Effect.sync(() => getUsageSync(userId, dayKey)),
    saveUsage: (userId, usage) =>
      Effect.sync(() => {
        sql.exec(
          "INSERT OR REPLACE INTO user_usage (user_id, day_key, forks_today, compute_minutes_today) VALUES (?, ?, ?, ?)",
          userId,
          usage.dayKey,
          usage.forksToday,
          usage.computeMinutesToday,
        )
      }),
  }
}

/**
 * Singleton Hub Durable Object on Cloudflare (`idFromName("hub")`).
 * Wraps `HubCore` over Durable Object SQLite storage.
 */
export class ShHubDurableObject {
  readonly #hub: HubCore

  constructor(ctx: { storage: { sql: DoSqlStorage } }) {
    this.#hub = new HubCore({ store: makeDurableObjectHubStore(ctx.storage.sql) })
  }

  get hub(): HubCore {
    return this.#hub
  }
}
