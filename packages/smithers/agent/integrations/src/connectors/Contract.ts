/** An operation on an account bound by the host. No caller-selected URLs or credentials. */
export type Fields = Readonly<Record<string, unknown>>
export interface Request {
  readonly method: "GET" | "POST" | "PATCH" | "PUT" | "REPORT" | "EVENT"
  readonly path: string
  readonly query?: Readonly<Record<string, string>>
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: unknown
  readonly encoding?: "json" | "form"
  readonly bytes?: boolean
}
export interface Reply {
  readonly status: number
  readonly body: unknown
  readonly headers?: Readonly<Record<string, string>>
}
export interface Operation {
  readonly service: string
  readonly name: string
  readonly kind: "read" | "write" | "event"
  readonly request: (input: Fields) => Request
  readonly decode: (reply: Reply, input: Fields) => Fields
}
export interface Example {
  readonly input: Fields
  readonly request: Request
  readonly reply: Reply
  readonly expected: Fields
}
export function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid field")
}
export function obj(value: unknown): Fields {
  check(value !== null && typeof value === "object" && !Array.isArray(value))
  return value as Fields
}
export function list(value: unknown): ReadonlyArray<unknown> {
  check(Array.isArray(value))
  return value
}
export function str(value: unknown): string {
  check(typeof value === "string" && value.trim().length > 0)
  return value
}
export function num(value: unknown): number {
  check(typeof value === "number" && Number.isFinite(value))
  return value
}
export function int(value: unknown): number {
  check(Number.isSafeInteger(value))
  return num(value)
}
export function seg(value: unknown): string {
  const part = str(value)
  check(!/[\\/\u0000-\u001f\u007f]/.test(part) && part !== "." && part !== "..")
  return encodeURIComponent(part)
}
export function opt(value: unknown): string | undefined {
  return value === undefined ? undefined : str(value)
}
