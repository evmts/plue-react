/**
 * Persist launch estimates in a local directory and join related records by launch
 * attempt.
 *
 * @since 1.0.0-rc.29
 */

import type { Estimate } from "@smthrs/agent"
import { createHash, randomUUID } from "node:crypto"
import {
  closeSync,
  constants as fsConstants,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs"
import { dirname, join } from "node:path"

const keyId = (key: Estimate.EstimateKey): string =>
  createHash("sha256")
    .update(JSON.stringify([key.runId, key.launchId, key.attempt]))
    .digest("hex")

const verifyDir = (dir: string): void => {
  const s = lstatSync(dir)
  if (s.isSymbolicLink()) throw new Error("Directory is a symlink")
  if (!s.isDirectory()) throw new Error("Not a directory")
  const mode = s.mode & 0o777
  if (mode !== 0o700) throw new Error(`Directory permissions too open: ${mode.toString(8)}`)
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("Cannot determine uid")
  if (s.uid !== uid) throw new Error("Directory not owned by current user")
}

const verifySafeFile = (path: string): void => {
  const s = lstatSync(path)
  if (s.isSymbolicLink()) throw new Error("File is a symlink")
  if (!s.isFile()) throw new Error("Not a regular file")
  const mode = s.mode & 0o777
  if ((mode & 0o077) !== 0) throw new Error("File permissions too open")
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("Cannot determine uid")
  if (s.uid !== uid) throw new Error("File not owned by current user")
}

const readSafe = (path: string): string | undefined => {
  verifySafeFile(path)
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
  try {
    const content = readFileSync(fd, "utf-8")
    return content
  } finally {
    closeSync(fd)
  }
}

const writeImmutable = (path: string, data: string): void => {
  const tmp = join(
    dirname(path),
    `.tmp.${randomUUID()}`
  )
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
  try {
    writeFileSync(fd, data)
  } finally {
    closeSync(fd)
  }
  try {
    linkSync(tmp, path)
  } finally {
    unlinkSync(tmp)
  }
}

const isValidKey = (key: unknown): key is Estimate.EstimateKey =>
  key !== null &&
  typeof key === "object" &&
  "runId" in key &&
  "launchId" in key &&
  "attempt" in key &&
  typeof (key as Estimate.EstimateKey).runId === "string" &&
  typeof (key as Estimate.EstimateKey).launchId === "string" &&
  typeof (key as Estimate.EstimateKey).attempt === "number"

const validateRecordKey = (record: { readonly key: Estimate.EstimateKey }, expectedId: string): boolean => {
  if (!isValidKey(record.key)) return false
  return keyId(record.key) === expectedId
}

/**
 * Open a file-backed estimate store. Claims, estimates and outcomes are immutable.
 * Progress updates replace the previous sample.
 *
 * @category constructors
 * @since 1.0.0-rc.29
 */
export const make = (directory: string): Estimate.Store => {
  verifyDir(directory)
  const pending: Array<Promise<void>> = []

  return {
    claim(input) {
      const id = keyId(input.key)
      const path = join(directory, `${id}.claim.json`)
      try {
        writeImmutable(path, JSON.stringify(input))
        return true
      } catch (err: unknown) {
        if (err !== null && typeof err === "object" && "code" in err && (err as { code: string }).code === "EEXIST") {
          return false
        }
        throw err
      }
    },
    estimate(record) {
      const id = keyId(record.key)
      writeImmutable(join(directory, `${id}.estimate.json`), JSON.stringify(record))
    },
    progress(record) {
      const id = keyId(record.key)
      const path = join(directory, `${id}.progress.json`)
      const tmp = join(directory, `.tmp.${randomUUID()}`)
      const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
      try {
        writeFileSync(fd, JSON.stringify(record))
      } finally {
        closeSync(fd)
      }
      renameSync(tmp, path)
    },
    outcome(record) {
      const id = keyId(record.key)
      writeImmutable(join(directory, `${id}.outcome.json`), JSON.stringify(record))
    },
    track(p) {
      pending.push(p)
    },
    async drain() {
      await Promise.allSettled(pending)
      pending.length = 0
    }
  }
}

/**
 * Group records by claim and validate each record key against its filename. Incomplete
 * launches can lack estimates, progress or outcomes.
 *
 * @category reading
 * @since 1.0.0-rc.29
 */
export const readAll = (directory: string): Array<{
  readonly claim: Estimate.ClaimInput
  readonly estimate?: Estimate.EstimateRecord
  readonly progress?: Estimate.ProgressRecord
  readonly outcome?: Estimate.OutcomeRecord
}> => {
  verifyDir(directory)
  const groups = new Map<string, {
    claim?: Estimate.ClaimInput
    estimate?: Estimate.EstimateRecord
    progress?: Estimate.ProgressRecord
    outcome?: Estimate.OutcomeRecord
  }>()

  for (const f of readdirSync(directory)) {
    const m = f.match(/^([a-f0-9]{64})\.(claim|estimate|progress|outcome)\.json$/)
    if (!m) continue
    const id = m[1]
    const kind = m[2]
    if (id === undefined || kind === undefined) continue
    if (!groups.has(id)) groups.set(id, {})
    const raw = readSafe(join(directory, f))
    if (raw === undefined) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`Malformed JSON in ${f}`)
    }
    if (parsed === null || typeof parsed !== "object" || !("key" in parsed)) {
      throw new Error(`Missing key in ${f}`)
    }
    if (!validateRecordKey(parsed as { readonly key: Estimate.EstimateKey }, id)) {
      throw new Error(`Mismatched key in ${f}`)
    }
    const g = groups.get(id)!
    if (kind === "claim") g.claim = parsed as Estimate.ClaimInput
    else if (kind === "estimate") g.estimate = parsed as Estimate.EstimateRecord
    else if (kind === "progress") g.progress = parsed as Estimate.ProgressRecord
    else if (kind === "outcome") g.outcome = parsed as Estimate.OutcomeRecord
  }

  const result: Array<{
    readonly claim: Estimate.ClaimInput
    readonly estimate?: Estimate.EstimateRecord
    readonly progress?: Estimate.ProgressRecord
    readonly outcome?: Estimate.OutcomeRecord
  }> = []

  for (const g of groups.values()) {
    if (g.claim === undefined) continue
    const entry: {
      readonly claim: Estimate.ClaimInput
      readonly estimate?: Estimate.EstimateRecord
      readonly progress?: Estimate.ProgressRecord
      readonly outcome?: Estimate.OutcomeRecord
    } = {
      claim: g.claim,
      ...(g.estimate !== undefined ? { estimate: g.estimate } : {}),
      ...(g.progress !== undefined ? { progress: g.progress } : {}),
      ...(g.outcome !== undefined ? { outcome: g.outcome } : {})
    }
    result.push(entry)
  }

  return result
}
