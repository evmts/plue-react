/** The flow the experiment ships changes to, and the outside world it touches. */

import { Action, Flow, HumanTask } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import type { AnyFlow, Implementations } from "./Host.ts"

export const Lookup = Action.make("crm/Lookup", {
  payload: { id: Schema.String },
  success: Schema.Struct({ name: Schema.String, seats: Schema.Number })
})
export const Tax = Action.make("tax/Rate", { payload: { id: Schema.String }, success: Schema.Number })
export const Charge = Action.make("pay/Charge", {
  payload: { id: Schema.String, seats: Schema.Number, price: Schema.Number },
  success: Schema.String,
  tier: "irreversible"
})
export const Mail = Action.make("mail/Send", {
  payload: { receipt: Schema.String, note: Schema.String },
  success: Schema.String,
  tier: "irreversible"
})

/** Everything that reached the outside world, in order. */
export type World = Array<string>

export const implementations = (world: World): Implementations =>
  Layer.mergeAll(
    Lookup.toLayer(({ id }) => Effect.sync(() => (world.push(`lookup ${id}`), { name: id, seats: 3 }))),
    Tax.toLayer(({ id }) => Effect.sync(() => (world.push(`tax ${id}`), 2))),
    Charge.toLayer(({ id, price, seats }) =>
      Effect.sync(() => (world.push(`charge ${id} ${seats * price}`), `rcpt-${id}`))
    ),
    Mail.toLayer(({ note, receipt }) =>
      Effect.sync(() => (world.push(`mail ${receipt} ${note}`), `${receipt}/${note}`))
    )
  )

const approval = () => HumanTask.action.call({ name: "approve", kind: "confirm", prompt: "Ship it?" })

const make = (body: any): AnyFlow =>
  Flow.make("billing/Onboard", { payload: { id: Schema.String }, success: Schema.String, body }) as never

/** Look the customer up, charge them, wait for a person, then write to them. */
const sell = (options: { readonly note: string; readonly price: number }) => (id: string) =>
  Lookup.call({ id }).pipe(
    Node.bindPlanned(
      Node.capture(options, (customer: any) => Charge.call({ id, seats: customer.seats, price: options.price }))
    ),
    Node.bindPlanned(
      Node.capture(options, (receipt: any) => approval().pipe(Node.andThen(Mail.call({ receipt, note: options.note }))))
    )
  )

export const v1 = make(Node.capture({ v: 1 }, ({ id }: any) => sell({ note: "v1", price: 10 })(id)))

/** A step is added in front of everything, so every address moves, and the mail changes. */
export const v2 = make(
  Node.capture({ v: 2 }, ({ id }: any) => Tax.call({ id }).pipe(Node.andThen(sell({ note: "v2", price: 10 })(id))))
)

/** The price changed too, after some customers were already charged. */
export const dearer = make(
  Node.capture({ v: 3 }, ({ id }: any) => Tax.call({ id }).pipe(Node.andThen(sell({ note: "v3", price: 12 })(id))))
)
