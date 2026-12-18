import { Subscription, UiSchema } from "@effect/ui"
import { BrowserHost, Html, HtmlCommand, HtmlSubscription } from "@effect/ui/html"
import { Effect, Layer, Schema, Stream } from "effect"
import { tokens } from "../../../../packages/ci/scripts/site/theme.ts"
import license from "../../../../packages/ci/scripts/site/fonts/OFL.txt?url"
import { CiRun, type CiResult } from "../protocol/CiRun.ts"
import { adjacent, duration, layout, previousWork, selectedResult } from "./CiLayout.ts"
import { renderWordmark } from "./LandingView.ts"
import "./ci.css"

const Problem = Schema.Literals(["signin", "forbidden", "empty", "offline"])
const Message = UiSchema.TaggedEnum({
  Received: { run: CiRun },
  Unavailable: { problem: Problem },
  Select: { label: Schema.String },
  Follow: {},
  Focused: {},
  Resize: { vertical: Schema.Boolean },
})
type H = Html.H<typeof Message.Type>
const Check = Html.ref("ci-check", "button")
const Model = Schema.Struct({
  run: Schema.NullOr(CiRun),
  selected: Schema.NullOr(Schema.String),
  problem: Schema.NullOr(Problem),
  vertical: Schema.Boolean,
})
type Model = typeof Model.Type
const decode = Schema.decodeUnknownSync(CiRun)

export function endpoint(search: string) {
  const params = new URLSearchParams(search)
  const url = new URLSearchParams()
  for (const key of ["sandboxId", "requestId"]) {
    const value = params.get(key)
    if (value) url.set(key, value)
  }
  return "/api/ci/run" + (url.size ? "?" + url : "")
}

function poll(url: string) {
  const read = Effect.tryPromise({
    try: async signal => {
      const response = await fetch(url, { cache: "no-store", signal, redirect: "error" })
      if (response.status === 401) return Message.Unavailable({ problem: "signin" })
      if (response.status === 403) return Message.Unavailable({ problem: "forbidden" })
      if (response.status === 404) return Message.Unavailable({ problem: "empty" })
      if (!response.ok) throw new Error()
      const run = decode(await response.json())
      if (new Set(run.results.map(r => r.label)).size !== run.results.length) throw new Error()
      return Message.Received({ run })
    },
    catch: () => "offline",
  }).pipe(Effect.timeout("10 seconds"), Effect.catch(() => Effect.succeed(Message.Unavailable({ problem: "offline" }))))
  // One request at a time. Closing the view interrupts even a pending read.
  return Stream.tick("1 second").pipe(
    Stream.mapEffect(() => read),
    Stream.takeUntil(m => m._tag === "Unavailable" && (m.problem === "signin" || m.problem === "forbidden")),
  )
}

const states = { hit: "Reused", ran: "Ran", running: "Running", waiting: "Waiting", failed: "Failed", skipped: "Skipped" }
const paths = {
  hit: "M13.8 2 4 13h7l-.8 9L20 11h-7z",
  ran: "m5 12 4.5 4.5L19 7",
  failed: "M6 6l12 12M6 18 18 6",
  skipped: "M6 12h12",
  waiting: "M12 6v6l4 2",
  clock: "M12 6v6l4 2M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0",
  follow: "M5 6h14M5 12h10M5 18h6m5-2 3 3 3-3m-3 3v-8",
}

function icon(h: H, status: keyof typeof paths | "running") {
  return h.span.class("ci-icon", status).attr("aria-hidden", "true").children(status === "running"
    ? [h.i(), h.i(), h.i()]
    : h.svg.attr("viewBox", "0 0 24 24").children(h.path.attr("d", paths[status])))
}

function graph(h: H, run: CiRun, selected: CiResult, vertical: boolean) {
  const { nodes, edges, xMax, yMax } = layout(run.results, vertical)
  const byLabel = new Set(run.results.map(r => r.label))
  return h.div.class("ci-stage").children(
    h.div.class("ci-graph").attr("role", "group").attr("aria-label", "Checks")
      .style({ maxWidth: xMax + "px", minWidth: Math.round(xMax * (vertical ? .75 : .76)) + "px", height: yMax + "px" })
      .children(
        h.svg.class("ci-wires").attr("viewBox", `0 0 ${xMax} ${yMax}`)
          .attr("preserveAspectRatio", "none").attr("aria-hidden", "true").children(
            edges.map(({ from, to, path }) => h.path.key(JSON.stringify([from.label, to.label]))
              .class(from.status, to.status === "running" && "ci-flow",
                (selected === from || selected === to) && "ci-near").attr("d", path)),
          ),
        nodes.map(({ r, style, hasOutput }, index) =>
          h.button.key("check-" + r.label).ref(Check.at(r.label))
            .class("ci-check", r.status, hasOutput && "ci-out", r.needs?.some(n => byLabel.has(n)) && "ci-in")
            .style(style).attr("title", r.label).attr("aria-pressed", String(r === selected))
            .attr("aria-controls", "ci-inspector")
            .on("click", Message.Select({ label: r.label }))
            .on("keydown", event => {
              if (event.alt || event.meta || event.ctrl || event.composing) return
              if (event.key === "Escape") return Message.Follow()
              if (!["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "Home", "End"].includes(event.key)) return
              const target = adjacent(nodes, index, event.key)
              if (target) return Message.Select({ label: target.r.label })
            }, { preventDefault: true })
            .children(
              h.span.class("ci-name", r.label.length >= 10 && "ci-long").children(r.label),
              h.span.class("ci-state").children(icon(h, r.status), states[r.status]),
              r.durationMs !== undefined ? h.span.class("ci-time").children(duration(r.durationMs)) : null,
            )),
      ),
  )
}

function inspect(h: H, run: CiRun, selected: CiResult, pinned: boolean) {
  const { label, status, savedMs, reason, durationMs } = selected
  const byLabel = new Map(run.results.map(r => [r.label, r]))
  const needs = Array.from(new Set(selected.needs))
  const blockers = needs.filter(name => {
    const source = byLabel.get(name)
    return source && source.status !== "ran" && source.status !== "hit"
  })
  const blocked = (status === "waiting" || status === "skipped") && blockers.length > 0
  return h.section.id("ci-inspector").class("ci-inspector").attr("aria-label", "Check details").children(
    h.div.class("ci-detail").children(
      h.h2.children(icon(h, status), h.span(label), h.small.class(status).children(states[status]),
        durationMs !== undefined ? h.small.class("ci-time").children(duration(durationMs)) : null),
      reason ? h.p(reason) : null,
      status === "hit" && savedMs !== undefined ? h.p.class("hit").children(duration(savedMs) + " of previous work reused") : null,
    ),
    needs.length ? h.div.class("ci-needs").children(
      h.span(blocked ? "Blocked by" : "Needs"),
      (blocked ? blockers : needs).map(name => {
        const source = byLabel.get(name)
        return source ? h.button.key(name).on("click", Message.Select({ label: name }))
          .attr("aria-label", name + ", " + states[source.status]).children(icon(h, source.status), name)
          : h.code.key(name).children(name)
      }),
    ) : null,
    pinned ? h.button.class("ci-follow").on("click", Message.Follow()).attr("title", "Esc")
      .children(icon(h, "follow"), "Follow run") : null,
  )
}

function summary(h: H, run: CiRun) {
  const saved = previousWork(run.results)
  const counts = { ran: 0, hit: 0, running: 0, waiting: 0, failed: 0, skipped: 0 }
  for (const r of run.results) counts[r.status]++
  return h.div.class("ci-summary").children(
    h.strong(`${run.results.length} check${run.results.length === 1 ? "" : "s"}`),
    (Object.keys(counts) as (keyof typeof counts)[]).filter(s => counts[s]).map(s =>
      h.span.key(s).children(icon(h, s), counts[s] + " " + states[s].toLowerCase())),
    saved !== undefined ? h.b.class("hit").children(duration(saved) + " of previous work reused") : null,
  )
}

function view(h: H, model: Model, example: boolean) {
  const { run, selected, problem, vertical } = model
  const current = selectedResult(run?.results ?? [], selected)
  const status = run?.status === "passed" ? "hit" : run?.status === "interrupted" ? "skipped" : run?.status
  return h.main.class("ci", vertical && "ci-vertical").children(
    h.header.children(
      h.a.class("ci-logo").attr("href", "/").attr("aria-label", "Smithers CI").children(renderWordmark(h), h.b("CI")),
      example ? h.span.class("ci-example").children("Example") : null,
      problem === "offline" ? h.span.class("ci-offline").attr("role", "status").children("Reconnecting…") : null,
      run && status ? h.div.class("ci-total").children(
        h.span.class("ci-status", status).attr("role", "status").children(
          icon(h, run.status === "passed" ? "ran" : status), run.status),
        h.span.class("ci-clock").children(icon(h, "clock"), duration(run.durationMs)),
      ) : null,
    ),
    run ? h.div.class("ci-body").key(run.id).children(
      h.div.class("ci-title").children(h.h1(run.title), h.code.attr("title", run.id).children(run.id)),
      h.div.class("ci-frame").children(
        summary(h, run),
        current ? graph(h, run, current, vertical) : h.div.class("ci-empty").children(
          run.status === "running" ? "Waiting for checks…" : "No checks recorded"),
        current ? inspect(h, run, current, selected !== null) : null,
      ),
    ) : h.div.class("ci-empty").attr("role", "status").children(
      problem === "signin" ? h.a.attr("href", "/api/auth/sign-in?return=" + encodeURIComponent(location.pathname + location.search)).children("Sign in with GitHub")
        : problem === "forbidden" ? "You don’t have access to this run."
        : problem === "empty" ? "No CI run yet."
        : problem === "offline" ? "Run unavailable." : "Loading run…",
    ),
  )
}

export function mountCi(root: HTMLElement, example?: Stream.Stream<CiRun>) {
  document.title = "Smithers CI"
  if (!document.getElementById("ci-theme")) {
    const style = document.createElement("style")
    style.id = "ci-theme"
    style.textContent = tokens
    document.head.append(style)
  }
  const link = document.createElement("link")
  link.rel = "license"
  link.href = license
  document.head.append(link)
  const source = example ? example.pipe(Stream.map(run => Message.Received({ run }))) : poll(endpoint(location.search))
  const reveal = (result: CiResult) => HtmlCommand.scrollIntoView(
    Check.at(result.label), () => Message.Focused(), { block: "nearest", inline: "nearest" },
  )
  const Page = Html.component({ name: "CiRun", model: Model, message: Message }).make({
    init: () => ({ run: null, selected: null, problem: null, vertical: false }),
    update: {
      Resize: ($, { vertical }) => $.evolve({ vertical }),
      Received: ($, { run }) => {
        const previous = $.model.run
        const same = previous?.id === run.id
        if (same && (previous.revision ?? 0) > (run.revision ?? 0)) return $.model
        const selected = same && run.results.some(r => r.label === $.model.selected) ? $.model.selected : null
        const next = $.evolve({ run, selected, problem: null })
        const result = selectedResult(run.results, selected)
        return result && (!same || selectedResult(previous.results, $.model.selected)?.label !== result.label)
          ? next.run(reveal(result)) : next
      },
      Unavailable: ($, { problem }) => problem === "offline" ? $.evolve({ problem })
        : $.evolve({ run: null, selected: null, problem }),
      Select: ($, { label }) => $.evolve({ selected: label }).run(HtmlCommand.focus(Check.at(label), () => Message.Focused())),
      Follow: $ => {
        const result = selectedResult($.model.run?.results ?? [], null)
        const next = $.evolve({ selected: null })
        return result ? next.run(HtmlCommand.focus(Check.at(result.label), () => Message.Focused())) : next
      },
      Focused: $ => $.model,
    },
    subscriptions: () => [
      Subscription.make("ci", source),
      HtmlSubscription.onMediaQuery("(max-width: 962px)", vertical => Message.Resize({ vertical })),
    ],
    view: (h, model) => view(h, model, !!example),
  })
  return Layer.launch(BrowserHost.mount(Page, {}, root)).pipe(Effect.runFork)
}
