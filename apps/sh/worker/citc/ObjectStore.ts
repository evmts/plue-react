/**
 * Injected content-addressed ObjectStore service (SHA-256 -> immutable bytes).
 *
 * Enforces SHA-256 integrity on EVERY put and get (`HubCorruptionError` on mismatch)
 * and bounded payload sizes (`maxBlobBytes`).
 */
import { Context, Effect, Layer } from "effect"
import { HubCorruptionError, HubNotFoundError, HubStorageError } from "./Errors.ts"
import { sha256Hex } from "./GitFormat.ts"

export const DEFAULT_MAX_BLOB_BYTES = 16 * 1024 * 1024
export const DEFAULT_MAX_STREAM_BLOB_BYTES = 128 * 1024 * 1024

function validateSha256(hex: string): string {
  const clean = hex.toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error(`invalid sha256 hex digest: ${hex}`)
  }
  return clean
}

export interface R2ObjectHandle {
  readonly size?: number
  readonly body?: ReadableStream<Uint8Array>
  readonly checksums?: { readonly sha256?: ArrayBuffer }
  arrayBuffer(): Promise<ArrayBuffer>
}

export interface R2BucketBinding {
  get(key: string): Promise<R2ObjectHandle | null>
  put(key: string, value: Uint8Array, options?: unknown): Promise<unknown>
  head(key: string): Promise<{ readonly size?: number; readonly key?: string } | unknown | null>
}

export interface StreamingR2BucketBinding {
  get(key: string): Promise<R2ObjectHandle | null>
  put(key: string, value: Uint8Array | ReadableStream<Uint8Array>, options?: unknown): Promise<unknown>
  head(key: string): Promise<{ readonly size?: number; readonly key?: string } | unknown | null>
}

export type ObjectStoreReadError = HubNotFoundError | HubCorruptionError | HubStorageError
export type ObjectStoreWriteError = HubCorruptionError | HubStorageError

export interface ObjectStoreService {
  readonly put: (
    bytes: Uint8Array,
    expectedSha256?: string,
  ) => Effect.Effect<string, ObjectStoreWriteError>
  readonly get: (sha256: string) => Effect.Effect<Uint8Array, ObjectStoreReadError>
  readonly has: (sha256: string) => Effect.Effect<boolean, HubStorageError>
}

export class ObjectStore extends Context.Service<ObjectStore, ObjectStoreService>()(
  "@smthrs/sh/citc/ObjectStore",
) {}

const verifyIntegrity = (
  expectedHex: string,
  bytes: Uint8Array,
): Effect.Effect<Uint8Array, HubCorruptionError> =>
  Effect.suspend(() => {
    const expected = expectedHex.toLowerCase()
    const actual = sha256Hex(bytes)
    if (actual !== expected) {
      return Effect.fail(
        new HubCorruptionError({
          expectedSha256: expected,
          actualSha256: actual,
          message: `blob integrity check failed: expected ${expected}, got ${actual}`,
        }),
      )
    }
    return Effect.succeed(bytes)
  })

const validateHexEffect = (
  operation: string,
  hex: string,
): Effect.Effect<string, HubStorageError> =>
  Effect.try({
    try: () => validateSha256(hex),
    catch: (cause) => new HubStorageError({ operation, message: String(cause), cause }),
  })

export function ObjectStoreMemory(maxBytes = DEFAULT_MAX_BLOB_BYTES): Layer.Layer<ObjectStore> {
  return Layer.effect(
    ObjectStore,
    Effect.sync(() => {
      const map = new Map<string, Uint8Array>()
      return {
        put: (bytes, expectedSha256) =>
          Effect.gen(function* () {
            if (bytes.byteLength > maxBytes) {
              return yield* Effect.fail(
                new HubStorageError({
                  operation: "objectStore.memory.put",
                  message: `blob size ${bytes.byteLength} exceeds limit ${maxBytes}`,
                }),
              )
            }
            const digest = sha256Hex(bytes)
            if (expectedSha256 !== undefined) {
              const clean = yield* validateHexEffect("objectStore.memory.validate", expectedSha256)
              if (clean !== digest) {
                return yield* Effect.fail(
                  new HubCorruptionError({
                    expectedSha256: clean,
                    actualSha256: digest,
                    message: `sha256 mismatch on put: expected ${clean}, got ${digest}`,
                  }),
                )
              }
            }
            if (!map.has(digest)) map.set(digest, new Uint8Array(bytes))
            return digest
          }),
        get: (sha256) =>
          Effect.gen(function* () {
            const clean = yield* validateHexEffect("objectStore.memory.validate", sha256)
            const found = map.get(clean)
            if (found === undefined) {
              return yield* Effect.fail(
                new HubNotFoundError({ kind: "blob", id: clean, message: `blob ${clean} not found` }),
              )
            }
            return yield* verifyIntegrity(clean, new Uint8Array(found))
          }),
        has: (sha256) =>
          validateHexEffect("objectStore.memory.validate", sha256).pipe(
            Effect.map((clean) => map.has(clean)),
          ),
      }
    }),
  )
}

export function ObjectStoreR2(
  bucket: R2BucketBinding,
  prefix = "blobs/",
  maxBytes = DEFAULT_MAX_BLOB_BYTES,
): Layer.Layer<ObjectStore> {
  return Layer.succeed(ObjectStore, {
    put: (bytes, expectedSha256) =>
      Effect.gen(function* () {
        if (bytes.byteLength > maxBytes) {
          return yield* Effect.fail(
            new HubStorageError({
              operation: "objectStore.r2.put",
              message: `blob size ${bytes.byteLength} exceeds limit ${maxBytes}`,
            }),
          )
        }
        const digest = sha256Hex(bytes)
        if (expectedSha256 !== undefined) {
          const clean = yield* validateHexEffect("objectStore.r2.validate", expectedSha256)
          if (clean !== digest) {
            return yield* Effect.fail(
              new HubCorruptionError({
                expectedSha256: clean,
                actualSha256: digest,
                message: `sha256 mismatch on put: expected ${clean}, got ${digest}`,
              }),
            )
          }
        }
        yield* Effect.tryPromise({
          try: () => bucket.put(`${prefix}${digest}`, bytes),
          catch: (cause) =>
            new HubStorageError({ operation: "objectStore.r2.put", message: String(cause), cause }),
        })
        return digest
      }),
    get: (sha256) =>
      Effect.gen(function* () {
        const clean = yield* validateHexEffect("objectStore.r2.validate", sha256)
        const bytes = yield* Effect.tryPromise({
          try: async () => {
            const obj = await bucket.get(`${prefix}${clean}`)
            if (obj === null) return undefined
            if (typeof obj.size === "number" && obj.size > maxBytes) {
              throw new Error(`R2 blob ${clean} size ${obj.size} exceeds limit ${maxBytes}`)
            }
            const arr = new Uint8Array(await obj.arrayBuffer())
            if (arr.byteLength > maxBytes) {
              throw new Error(`R2 blob ${clean} length ${arr.byteLength} exceeds limit ${maxBytes}`)
            }
            return arr
          },
          catch: (cause) =>
            new HubStorageError({ operation: "objectStore.r2.get", message: String(cause), cause }),
        })
        if (bytes === undefined) {
          return yield* Effect.fail(
            new HubNotFoundError({ kind: "blob", id: clean, message: `blob ${clean} not found in R2` }),
          )
        }
        return yield* verifyIntegrity(clean, bytes)
      }),
    has: (sha256) =>
      Effect.gen(function* () {
        const clean = yield* validateHexEffect("objectStore.r2.validate", sha256)
        return yield* Effect.tryPromise({
          try: async () => (await bucket.head(`${prefix}${clean}`)) !== null,
          catch: (cause) =>
            new HubStorageError({ operation: "objectStore.r2.has", message: String(cause), cause }),
        })
      }),
  })
}
