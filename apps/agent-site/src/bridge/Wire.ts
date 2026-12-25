/**
 * What the page and the bridge say to each other: JSON text frames over one WebSocket on 127.0.0.1.
 * The page can pair, run a prompt and cancel. No frame carries a command, a path, a URL or an environment value.
 */
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { FailureCode, RunEvent, RunRequest } from "../contract.ts"
import type { Limits } from "../limits.ts"

export const DEFAULT_PORT = 7717
export const PATH = "/v1"
export const SUBPROTOCOL = "smithers-agent-bridge.v1"

/** 12 of these 32 characters: 60 random bits, and none that look alike. */
export const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz023456789"
export const CODE_LENGTH = 12
const CODE = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`)

const bounded = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max))

/** Page to bridge. */
export const ToBridge = Schema.Union([
  Schema.Struct({ type: Schema.Literal("pair"), code: bounded(64) }),
  Schema.Struct({ type: Schema.Literal("run"), request: RunRequest.mapFields((fields) => ({ ...fields, id: bounded(128) })) }),
  Schema.Struct({ type: Schema.Literal("cancel"), id: bounded(128) })
])
export type ToBridge = typeof ToBridge.Type

/** Bridge to page. */
export const ToPage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("paired"), agent: Schema.Struct({ name: bounded(64) }) }),
  Schema.Struct({ type: Schema.Literal("refused"), code: FailureCode }),
  Schema.Struct({ type: Schema.Literal("event"), event: RunEvent })
])
export type ToPage = typeof ToPage.Type

/** An unknown field is refused, not dropped: a frame that asks for more than the protocol has is not honoured in part. */
const strict = { onExcessProperty: "error" } as const
const toBridge = Schema.decodeUnknownOption(Schema.fromJsonString(ToBridge), strict)
const toPage = Schema.decodeUnknownOption(Schema.fromJsonString(ToPage), strict)

export const decodeToBridge = (frame: string): Option.Option<ToBridge> => toBridge(frame)
export const decodeToPage = (frame: string): Option.Option<ToPage> => toPage(frame)
export const encode = (frame: ToBridge | ToPage): string => JSON.stringify(frame)

/** A UTF-8 byte is at most six as JSON (`\u0001`), so a prompt at its own ceiling always fits its frame. */
export const maxFrameToBridge = (limits: Limits): number => limits.inputBytes * 6 + 1024

/** The largest `done` a run can end with: everything it was allowed to say, escaped. */
export const maxFrameToPage = (limits: Limits): number => limits.outputBytes * 6 + 1024

/** The most frames a page may send in `windowMs`. A person pressing Run and Stop stays far below it. */
export const FRAME_RATE = { frames: 30, windowMs: 10_000 } as const

export const isCode = (code: string): boolean => CODE.test(code)
export const formatPairing = (pairing: { readonly port: number; readonly code: string }): string =>
  `${pairing.port}.${pairing.code}`
