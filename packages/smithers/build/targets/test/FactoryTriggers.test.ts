/**
 * `Smithers.Factory`'s `triggers`: repository flows bound to events with
 * `@smthrs/triggers`' `Trigger.bind`, projected into `.smithers/factory.json`
 * as a plugin manifest's `contributes.triggers` (ruling FLOW-10), the rows a
 * host that receives a push or a pull request matches.
 */
import { Action, Flow } from "@smthrs/flow"
import { On, Trigger } from "@smthrs/triggers"
import { describe, expect, it } from "vitest"
import * as Factory from "../src/Factory.ts"
import type * as FlowCatalog from "../src/FlowCatalog.ts"

const step = Action.make("gate/step", { payload: {} })
const Gate = Flow.make("gate", { payload: {}, body: () => step.call({}) })
const Nested = Flow.make("bench/gate", { payload: {}, body: () => step.call({}) })

const row = (id: string, kind: FlowCatalog.Row["kind"]): FlowCatalog.Row => ({
  id,
  description: `Describes ${id}.`,
  summary: null,
  featured: false,
  kind,
  path: `.smithers/flows/${id}/flow.${kind}`,
  capabilities: [],
  model: null,
  modelInvocable: false
})

const triggers = {
  "gate-main": Trigger.bind({ flow: Gate, on: On.push({ branches: ["main"] }) }),
  "gate-pull-request": Trigger.bind({ flow: Gate, on: On.pullRequest() })
}

describe("Smithers.Factory triggers", () => {
  it("projects each binding as a manifest row under apiVersion 1, in declaration order", () => {
    const text = Factory.renderProjection(Factory.Factory({ summary: "S.", triggers }), [row("gate", "ts")])
    const json = JSON.parse(text)
    expect(Object.keys(json)[0]).toBe("apiVersion")
    expect(json.apiVersion).toBe(1)
    expect(json.contributes).toEqual({
      triggers: [
        { on: "github.push", flow: "gate", title: "gate-main", branches: ["main"] },
        { on: "github.pull_request", flow: "gate", title: "gate-pull-request" }
      ]
    })
    const parsed = Factory.parseProjection(text)
    expect(typeof parsed === "string" ? parsed : parsed.contributes).toEqual(json.contributes)
  })

  it("preserves explicit hosted CI enrollment through rendering and parsing", () => {
    const ci = Flow.make("ci", { payload: {}, body: () => step.call({}) })
    const options = {
      summary: "S.",
      triggers: { "ci-push": Trigger.bind({ flow: ci, on: On.push({ branches: ["main"] }) }) }
    }
    const workflow = { ...row("ci", "ts"), path: ".smithers/workflows/ci.ts" }
    const text = Factory.renderProjection(Factory.Factory({ ...options, hostedCi: 1 }), [workflow])
    expect(Factory.parseProjection(text)).toMatchObject({ apiVersion: 1, hostedCi: 1 })
    const local = Factory.renderProjection(Factory.Factory(options), [workflow])
    expect(local).not.toContain("hostedCi")
    expect(Factory.renderProjection(Factory.Factory({ ...options, hostedCi: undefined }), [workflow])).toBe(local)
    expect(() => Factory.Factory({ ...options, hostedCi: 2 as 1 })).toThrow()
    const unbound = Factory.Factory({ summary: "S.", hostedCi: 1 })
    expect(() => Factory.renderProjection(unbound, [workflow])).toThrow(/binding to ci/)
    const wrongPath = Factory.Factory({ ...options, hostedCi: 1 })
    expect(() => Factory.renderProjection(wrongPath, [row("ci", "ts")])).toThrow(/workflows\/ci/)
    const manual = Factory.Factory({
      summary: "S.",
      hostedCi: 1,
      triggers: { "ci-manual": Trigger.bind({ flow: ci, on: On.manual() }) }
    })
    expect(() => Factory.renderProjection(manual, [workflow])).toThrow(/binding to ci/)
  })

  it("leaves apiVersion and contributes out when nothing is bound", () => {
    for (const factory of [Factory.Factory({ summary: "S." }), Factory.Factory({ summary: "S.", triggers: {} })]) {
      const text = Factory.renderProjection(factory, [])
      expect(text).not.toContain("apiVersion")
      expect(text).not.toContain("contributes")
    }
  })

  it("binds a workflow from .smithers/workflows/<name>.vibe as it binds a flow.ts", () => {
    const vibe = { ...row("gate", "ts"), path: ".smithers/workflows/gate.vibe" }
    const json = JSON.parse(Factory.renderProjection(Factory.Factory({ summary: "S.", triggers }), [vibe]))
    expect(json.flows[0]).toMatchObject({ id: "gate", kind: "ts", path: ".smithers/workflows/gate.vibe" })
    expect(json.contributes.triggers.map((trigger: { flow: string }) => trigger.flow)).toEqual(["gate", "gate"])
  })

  it("refuses a binding whose flow is no discovered module workflow with a one-segment name", () => {
    const render = (flows: Record<string, Trigger.Binding>, catalog: ReadonlyArray<FlowCatalog.Row>) => () =>
      Factory.renderProjection(Factory.Factory({ summary: "S.", triggers: flows }), catalog)
    expect(render(triggers, [])).toThrow(
      /triggers\["gate-main"\] binds the flow "gate", which is no discovered module workflow/
    )
    expect(render(triggers, [row("gate", "mdx")])).toThrow(/binds the flow "gate"/)
    expect(render({ nested: Trigger.bind({ flow: Nested, on: On.manual() }) }, [row("bench/gate", "ts")])).toThrow(
      /binds the flow "bench\/gate"/
    )
  })

  it("refuses a triggers value that is not a record of ids to bindings", () => {
    const declare = (value: unknown) => () =>
      Factory.Factory({ summary: "S.", triggers: value as Record<string, Trigger.Binding> })
    expect(declare([])).toThrow(/Factory triggers must be a record/)
    expect(declare(null)).toThrow(/Factory triggers must be a record/)
    expect(declare({ "Gate Main": triggers["gate-main"] })).toThrow(/Factory triggers key "Gate Main"/)
    expect(declare({ gate: { flow: "gate" } })).toThrow(/Factory triggers\["gate"\]/)
    const many = Object.fromEntries(
      Array.from({ length: Factory.maximumTriggers + 1 }, (_, index) => [`t${index}`, triggers["gate-main"]])
    )
    expect(declare(many)).toThrow(/more than 64 bindings/)
  })
})
