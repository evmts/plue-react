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
  const { jobs, repo, run } = example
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
        h.b.children("W" + (i + 1)), ...list.filter(job => job.worker === i).map(block)
      ))
    )
  )
  const tab = (name, id) => {
    const input = h.input.attr("type", "radio").attr("name", "example").attr("value", id)
    return h.label.children(id === "failure" ? input.attr("checked", "") : input, h.span.children(name))
  }
  const point = ranked.find(x => x.risk === 75)
  const matrix = Array.from({ length: point.active }, (_, i) => h.i.class(i < point.green ? "clean" : "late").children(""))
  return h.fieldset.class("instrument").children(
    h.legend.class("visually-hidden").children("Explore Smithers CI"),
    h.div.class("modes").children(tab("Fail fast", "failure"), tab("Confidence", "confidence"), tab("Reuse work", "reuse")),
    h.div.class("display failure").children(
      h.div.class("metadata").children(
        h.a.attr("href", "https://github.com/" + repo + "/actions/runs/" + run).children("Vite ↗"),
        " · " + jobs.length + " checks · " + workers + " workers", h.span.children("Simulated run")
      ),
      lanes("Usual order", usual),
      h.div.class("scale").attr("aria-hidden", "true").children(
        ...Array.from({ length: limit + 1 }, (_, i) => h.span.children(clock(i * minute)))
      ),
      lanes("Smithers", predicted),
      h.div.class("inspection").attr("aria-live", "polite").children(
        h.b.children(label(red)), h.span.children("Finish " + finish(red))
      ),
      h.p.class("result").children(h.strong.children(clock(failure(usual).end - red.end) + " sooner"),
        " · Same " + jobs.length + " checks", h.small.children("Select a bar to compare"))
    ),
    h.div.class("display confidence").children(
      h.div.class("metadata").children("4 workers · 18 repos", h.span.children("Simulation")),
      h.div.class("cohort").children(
        h.div.class("samples").attr("aria-hidden", "true").children(...matrix),
        h.div.children(h.strong.children((100 * point.green / point.active).toFixed(1) + "%"),
          h.h3.children("Finished cleanly"),
          h.p.children(point.green + " of " + point.active + " runs"), h.b.children(point.active - point.green + " failed later"))
      ),
      h.p.children("At 75% of predicted risk checked, these runs were still going with no failures. Each mark is one run."),
      h.a.attr("href", "/docs/predictive-benchmark#early-confidence").children("See all checkpoints →")
    ),
    h.div.class("display reuse").children(
      h.div.class("metadata").children("Commander.js · 4 commits", h.span.children("Measured")),
      chart(h, reuse, "Reuse work", "Total time across all four commits. All results matched.", "reuse"),
      h.a.attr("href", "/docs/about/benchmarks#verified-repository-replays").children("See replay data →")
    )
  )
}
