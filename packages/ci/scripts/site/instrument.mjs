// Paired schedules from the same nine historical jobs. Compute placement
// from durations in both orders and draw them on a shared time scale.
const clock = ms => Math.floor(ms / 60000) + ":" + String(Math.floor(ms / 1000) % 60).padStart(2, "0")
const positions = (jobs, workers) => {
  const ends = Array(workers).fill(0)
  return jobs.map(job => {
    const worker = ends.indexOf(Math.min(...ends))
    const start = ends[worker]
    const end = start + job.durationMs
    ends[worker] = end
    return { ...job, worker, start, end }
  })
}

export function instrument(h, evidence, reuse, chart) {
  const { workers, example, ranked } = evidence
  const { jobs } = example
  const usual = positions([...jobs].sort((a,b) => a.usual - b.usual), workers)
  const predicted = positions(jobs, workers)
  const failure = list => list.find(job => job.failed)
  const red = failure(predicted)
  const minute = 60_000
  const limit = Math.ceil(Math.max(...[...usual, ...predicted].map(job => job.end)) / minute)
  const pct = ms => (100 * ms / (limit * minute)).toFixed(4) + "%"
  const label = job => job.target.slice(3).replace("-latest", "").replace("build-test-node-", "Build + test / Node ")
    .replace(/-(windows|ubuntu|macos)$/, (_, os) => " / " + ({ windows: "Windows", ubuntu: "Linux", macos: "macOS" })[os])
  const finish = job => clock(usual[job.usual].end) + " → " + clock(predicted.find(x => x.usual === job.usual).end)
  const block = job => {
    const text = label(job) + " · " + (job.failed ? "Failed" : "Passed") + " · Finish " + finish(job)
    return h.span.class("job" + (job.failed ? " broken" : "")).attr("data-check", String(job.usual))
      .attr("style", "left:" + pct(job.start) + ";width:" + pct(job.durationMs))
      .attr("role", "img").attr("aria-label", text).attr("title", text).attr("tabindex", "0")
      .children(job.failed ? "×" : "")
  }
  const lanes = (title, list) => h.div.class("schedule").children(
    h.div.class("schedule-name").children(h.strong.children(title), h.span.children("× Failed at " + clock(failure(list).end))),
    h.div.class("tracks").attr("style", "--minute:" + pct(minute) + ";--red:" + pct(failure(list).end)).children(
      ...Array.from({ length: workers }, (_, i) => h.div.class("track").children(
        ...list.filter(job => job.worker === i).map(block)
      ))
    )
  )
  const tab = (name, id, icon = "") => {
    const input = h.input.attr("type", "radio").attr("name", "example").attr("value", id)
    return h.label.children(id === "reuse" ? input.attr("checked", "") : input, h.span.children(icon, name))
  }
  const point = ranked.find(x => x.risk === 75)
  const matrix = Array.from({ length: point.active }, (_, i) => h.i.class(i < point.green ? "clean" : "late").children(""))
  return h.fieldset.class("instrument").children(
    h.legend.class("visually-hidden").children("Explore Smithers CI"),
    h.div.class("modes").children(tab("Reuse work", "reuse", "{{reuse}}"), " ", tab("Fail fast", "failure", "{{bolt}}"), " ", tab("Will it pass?", "confidence")),
    h.div.class("display failure").children(
      h.a.class("chart-title").attr("href", "/docs/about/benchmarks#fail-fast").children(
        clock(failure(usual).end - red.end) + " sooner ↗", h.small.children("Vite · Simulation")
      ),
      lanes("Usual order", usual),
      h.div.class("scale").attr("aria-hidden", "true").children(
        ...Array.from({ length: limit + 1 }, (_, i) => h.span.children(i % 2 === 0 ? clock(i * minute) : ""))
      ),
      lanes("Smithers", predicted),
      h.div.class("inspection").attr("aria-live", "polite").children(
        h.b.children(label(red)), h.span.children("Finish " + finish(red))
      )
    ),
    h.div.class("display confidence").children(
      h.h2.children("Move on when CI is likely to pass"),
      h.p.children("Your agent can wait for the riskiest checks to pass, then start its next task while CI finishes."),
      h.a.class("chart-link").attr("href", "/docs/predictive-benchmark#early-confidence").children(
        h.div.class("cohort").children(
          h.div.class("samples").attr("aria-hidden", "true").children(...matrix),
          h.div.children(
            h.strong.children(point.green + " passed"),
            h.b.children(point.active - point.green + " failed later")
          )
        ),
        h.span.children("After that signal, " + (100 * point.green / point.active).toFixed(1) + "% of " + point.active + " simulated runs passed ↗")
      )
    ),
    h.div.class("display reuse").children(
      h.a.class("chart-link").attr("href", "/docs/about/benchmarks#verified-repository-replays").children(
        chart(h, reuse, "Commander.js · " + reuse.commits + " commits ↗", "Same results with and without caching.", "reuse")
      )
    )
  )
}
