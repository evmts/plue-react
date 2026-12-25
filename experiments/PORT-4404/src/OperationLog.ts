/** The store's history: one line per operation, each naming the one before it, appended and flushed. */
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { syncDirectory } from "./ObjectStore.ts"

/** Where one workspace stood after an operation; without a `commit`, the operation forgot the workspace. */
export interface Record {
  readonly kind: string
  readonly workspace: string
  readonly path?: string
  readonly commit?: string
  readonly tree?: string
  /** The commit the working copy sits on, `@-`. */
  readonly base?: string | null
  readonly change?: string
}
export interface Operation extends Record {
  readonly id: string
  readonly parent: string
  readonly at: number
}
/** A workspace's current state: an operation that did not forget it. */
export type View = Operation & Required<Pick<Operation, "path" | "commit" | "tree" | "change">> & {
  readonly base: string | null
}
export type Views = ReadonlyMap<string, View>

const idOf = (operation: Omit<Operation, "id">): string =>
  createHash("sha256").update(JSON.stringify(operation)).digest("hex")

const advance = (views: Map<string, View>, operation: Operation): void => {
  if (operation.commit === undefined) views.delete(operation.workspace)
  else views.set(operation.workspace, operation as View)
}

/** Every workspace as of the last of `operations`. */
export const fold = (operations: Iterable<Operation>): Views => {
  const views = new Map<string, View>()
  for (const operation of operations) advance(views, operation)
  return views
}

export class OperationLog {
  readonly operations: Array<Operation> = []
  /** Every workspace as of the last operation. */
  readonly views = new Map<string, View>()
  private readonly path: string
  private offset = 0

  constructor(directory: string) {
    this.path = join(directory, "operations.jsonl")
  }

  /**
   * Reads what other processes appended. A last line cut short by a crash was never acknowledged, so it is dropped
   * and the next append overwrites it; damage anywhere else is an error, because history after it cannot be trusted.
   */
  refresh(): void {
    let bytes: Buffer
    try {
      const size = fs.statSync(this.path).size
      if (size === this.offset) return
      if (size < this.offset) throw new Error("the operation log is shorter than it was")
      const fd = fs.openSync(this.path, "r")
      try {
        bytes = Buffer.alloc(size - this.offset)
        fs.readSync(fd, bytes, 0, bytes.length, this.offset)
      } finally {
        fs.closeSync(fd)
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT" && this.offset === 0) return
      throw cause
    }
    for (let at = 0; at < bytes.length;) {
      const end = bytes.indexOf(10, at)
      let operation: Operation | undefined
      try {
        const { id, ...rest } = JSON.parse(bytes.toString("utf8", at, end === -1 ? bytes.length : end)) as Operation
        if (id === idOf(rest) && rest.parent === (this.operations.at(-1)?.id ?? "")) operation = { id, ...rest }
      } catch {
        // Not a whole record.
      }
      if (operation === undefined || end === -1) {
        if (end === -1 || end === bytes.length - 1) return
        throw new Error(`the operation log is damaged after operation ${this.operations.length}`)
      }
      this.operations.push(operation)
      advance(this.views, operation)
      this.offset += end + 1 - at
      at = end + 1
    }
  }

  append(record: Record): Operation {
    const rest = { parent: this.operations.at(-1)?.id ?? "", at: Date.now(), ...record }
    const operation: Operation = { id: idOf(rest), ...rest }
    const line = Buffer.from(`${JSON.stringify(operation)}\n`)
    const fd = fs.openSync(this.path, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600)
    try {
      fs.ftruncateSync(fd, this.offset)
      fs.writeSync(fd, line, 0, line.length, this.offset)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (this.offset === 0) syncDirectory(join(this.path, ".."))
    this.offset += line.length
    this.operations.push(operation)
    advance(this.views, operation)
    return operation
  }
}
