/**
 * Shared connector request types and field validators for account-bound operations.
 *
 * @since 1.0.0
 */

/**
 * Named input or output fields for a connector operation.
 *
 * @since 1.0.0
 * @category models
 */
export type Fields = Readonly<Record<string, unknown>>

/**
 * A provider request plan. The host supplies the account, origin and credentials.
 *
 * @since 1.0.0
 * @category models
 */
export interface Request {
  readonly method: "GET" | "POST" | "PATCH" | "PUT" | "REPORT" | "EVENT"
  readonly path: string
  readonly query?: Readonly<Record<string, string>>
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: unknown
  readonly encoding?: "json" | "form"
  readonly bytes?: boolean
}

/**
 * The status, body and optional headers returned to an operation decoder.
 *
 * @since 1.0.0
 * @category models
 */
export interface Reply {
  readonly status: number
  readonly body: unknown
  readonly headers?: Readonly<Record<string, string>>
}

/**
 * Builds a request from caller input and decodes the reply against the same input.
 *
 * @since 1.0.0
 * @category models
 */
export interface Operation {
  readonly service: string
  readonly name: string
  readonly kind: "read" | "write" | "event"
  readonly request: (input: Fields) => Request
  readonly decode: (reply: Reply, input: Fields) => Fields
}

/**
 * One offline exchange pairing the expected request and result with sample input and a reply.
 *
 * @since 1.0.0
 * @category models
 */
export interface Example {
  readonly input: Fields
  readonly request: Request
  readonly reply: Reply
  readonly expected: Fields
}

/**
 * Rejects a falsy condition without including the field value in the error.
 *
 * @since 1.0.0
 * @category validation
 */
export function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid field")
}

/**
 * Accepts a non-null object and rejects arrays.
 *
 * @since 1.0.0
 * @category validation
 */
export function obj(value: unknown): Fields {
  check(value !== null && typeof value === "object" && !Array.isArray(value))
  return value as Fields
}

/**
 * Requires an array and leaves element validation to the caller.
 *
 * @since 1.0.0
 * @category validation
 */
export function list(value: unknown): ReadonlyArray<unknown> {
  check(Array.isArray(value))
  return value
}

/**
 * Requires a nonblank string and preserves its original whitespace.
 *
 * @since 1.0.0
 * @category validation
 */
export function str(value: unknown): string {
  check(typeof value === "string" && value.trim().length > 0)
  return value
}

/**
 * Requires a finite number without coercing strings.
 *
 * @since 1.0.0
 * @category validation
 */
export function num(value: unknown): number {
  check(typeof value === "number" && Number.isFinite(value))
  return value
}

/**
 * Requires a safe integer, including zero and negative integers.
 *
 * @since 1.0.0
 * @category validation
 */
export function int(value: unknown): number {
  check(Number.isSafeInteger(value))
  return num(value)
}

/**
 * Encodes a path segment after rejecting separators, control characters and dot segments.
 *
 * @since 1.0.0
 * @category encoding
 */
export function seg(value: unknown): string {
  const part = str(value)
  check(part !== "." && part !== "..")
  for (const char of part) check(char >= " " && char !== "\u007f" && char !== "\\" && char !== "/")
  return encodeURIComponent(part)
}

/**
 * Allows an absent field and otherwise applies the nonblank string check.
 *
 * @since 1.0.0
 * @category validation
 */
export function opt(value: unknown): string | undefined {
  return value === undefined ? undefined : str(value)
}
