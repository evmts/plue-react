// Run with node --test research-quality.test.mjs. Every case decodes through the real
// schema; the last ones execute the real durable flows.
import assert from "node:assert/strict"
import { loadWorkflows } from "./test-program.mjs"
import { test } from "node:test"
import { quality } from "./site/research-quality.mjs"

const ids = ["flake-quarantine", "canary-health", "visual-regressions", "flake-repair", "localized-screenshots"]
const loaded = await loadWorkflows(ids)
const [quarantine, canary, visual, repair, screenshots] = ids.map((id, index) => {
  const module = loaded["m" + index]
  const decode = value => loaded.Schema.decodeUnknownSync(module.Data)(value)
  return {
    module, decode,
    sample: () => JSON.parse(quality.find(item => item.id === id).sample),
    assess: value => module.assess(decode(value)),
    text: value => module.evaluate(decode(value))
  }
})
const change = (flow, edit) => {
  const value = flow.sample()
  edit(value)
  return value
}
const rejects = (flow, edit) => assert.throws(() => flow.decode(change(flow, edit)))
const reasons = (value, pattern) => assert.match(value.reasons.join("\n"), pattern)

test("each definition is complete and its example runs through the durable flow", async () => {
  assert.deepEqual(quality.map(item => item.id), ids)
  for (const [index, item] of quality.entries()) {
    assert.deepEqual(Object.keys(item), ["id", "name", "label", "maxLength", "sample", "description", "steps"])
    assert.match(item.label, / \(JSON\)$/)
    assert.equal(item.steps.length, 3)
    assert.ok(item.steps.every(step => step.length === 2 && step.every(Boolean)))
    assert.ok(item.sample.length <= item.maxLength)
    const module = loaded["m" + index]
    const { executionId, result } = await module.run(item.sample)
    assert.ok(executionId)
    assert.equal(result, module.evaluate(JSON.parse(item.sample)))
    await assert.rejects(module.run("{"))
    await assert.rejects(module.run("{}"))
  }
})

test("quarantine is proposed only for one exact test with mixed results", () => {
  const { assess, text, sample } = quarantine
  const result = assess(sample())
  assert.equal(result.decision, "propose")
  assert.deepEqual(result.requests.map(item => item.decision), ["proposed", "rejected"])
  reasons(result.requests[1], /Never passed here/)
  assert.match(text(sample()), /^Proposed 1 of 2 .*\nQuarantine until 2026-12-30 .* 2 passed, 1 failed · Owner: Payments\n/)

  const first = edit => assess(change(quarantine, edit)).requests[0]
  for (const field of ["test", "environment", "revision"]) {
    const split = first(value => { value.runs[1][field] = "other" })
    assert.equal(split.decision, "rejected", field)
    reasons(split, /No failure recorded/)
  }
  for (const result of ["skipped", "cancelled"]) reasons(first(value => { value.runs[1].result = result }), /No failure recorded/)
  reasons(first(value => { value.runs[2].runId = "ci-102" }), /duplicate run IDs: ci-102/)
  reasons(first(value => { value.runs[3].runId = "ci-102" }), /duplicate run IDs: ci-102/)
  reasons(first(value => { value.requests.push({ ...value.requests[0], owner: "Other" }) }), /one request/)
})

test("quarantine requires an owner and a real expiry inside the limit", () => {
  const first = edit => quarantine.assess(change(quarantine, value => edit(value.requests[0], value))).requests[0]
  for (const owner of [undefined, "none", "TBD", "n/a", "--"]) reasons(first(request => { request.owner = owner }), /Name an owner/)
  for (const expires of [undefined, "2026-02-30", "soon", "2027-1-1"]) reasons(first(request => { request.expires = expires }), /real YYYY-MM-DD/)
  for (const expires of ["2026-12-23", "2026-12-01"]) reasons(first(request => { request.expires = expires }), /must be after/)
  assert.equal(first(request => { request.expires = "2027-01-06" }).decision, "proposed")
  reasons(first(request => { request.expires = "2027-01-07" }), /14-day limit/)
  reasons(first((_, value) => { value.asOf = "2026-13-01" }), /asOf/)
})

test("quarantine refuses blanket names even when runs carry them", () => {
  for (const name of ["*", "all", "src/**", "checkout *", "checkout/*", ".*"]) {
    const result = quarantine.assess(change(quarantine, value => {
      for (const run of value.runs) run.test = name
      value.requests = [{ ...value.requests[0], test: name }]
    }))
    assert.equal(result.decision, "hold", name)
    reasons(result.requests[0], /not a pattern/)
  }
  const plain = quarantine.assess(change(quarantine, value => {
    for (const run of value.runs) run.test = "multiplies 2 * 3"
    value.requests = [{ ...value.requests[0], test: "multiplies 2 * 3" }]
  }))
  assert.equal(plain.decision, "propose")
  const open = change(quarantine, value => { value.requests = [] })
  assert.equal(quarantine.assess(open).unrequested.length, 1)
  assert.match(quarantine.text(open), /Hold[\s\S]*Also mixed/)
})

const healthy = edit => change(canary, value => {
  value.metrics[2].p95Ms = 250
  value.metrics[2].errors = 12
  edit?.(value)
})

test("canary passes only inside every absolute and relative budget", () => {
  const { assess, text } = canary
  assert.equal(assess(healthy()).decision, "healthy")
  assert.match(text(healthy()), /^Healthy[\s\S]*a person decides/)
  const blocked = assess(canary.sample())
  assert.equal(blocked.decision, "blocked")
  assert.deepEqual(blocked.slices.map(item => item.healthy), [true, false])
  assert.match(text(canary.sample()), /eu · error rate rose .*; p95 rose from 240 to 290 ms/)
  const us = edit => assess(healthy(value => {
    value.metrics[0].requests = value.metrics[1].requests = 10000
    value.metrics[1].errors = 0
    value.metrics[0].errors = 0
    value.metrics[1].p95Ms = 200
    edit(value.metrics[0], value)
  })).slices[0]
  assert.equal(us(metric => { metric.errors = 20 }).healthy, true)
  reasons(us(metric => { metric.errors = 21 }), /allowed increase is 0.2 points/)
  assert.equal(us(metric => { metric.p95Ms = 220 }).healthy, true)
  reasons(us(metric => { metric.p95Ms = 221 }), /allowed increase is 10%/)
  reasons(us((metric, value) => { metric.p95Ms = 401; value.metrics[1].p95Ms = 400 }), /exceeds 400 ms/)
  reasons(us((metric, value) => { metric.errors = 101; value.metrics[1].errors = 101 }), /exceeds 1%/)
})

test("canary comparisons stay exact at the largest request counts", () => {
  const result = extra => canary.assess(healthy(value => {
    value.budgets.maxErrorBps = 10000
    for (const metric of value.metrics) {
      metric.requests = 1000000000
      metric.errors = 0
    }
    value.metrics[0].errors = 2000000 + extra
  })).decision
  assert.equal(result(0), "healthy")
  assert.equal(result(1), "blocked")
})

test("canary blocks missing, mismatched and ambiguous evidence", () => {
  const cases = [
    [value => { value.metrics.pop() }, /missing control/],
    [value => { value.metrics = [] }, /missing canary/],
    [value => { value.metrics[0].revision = "old" }, /canary measured old, expected a17c8f2/],
    [value => { value.metrics[1].revision = "a17c8f2" }, /control measured a17c8f2/],
    [value => { value.metrics[0].window = "yesterday" }, /window is yesterday/],
    [value => { value.metrics[0].requests = 999 }, /999 of 1000 required/],
    [value => { value.metrics[1].requests = 0 }, /errors exceed requests/],
    [value => { value.metrics.push({ ...value.metrics[0] }) }, /2 canary records/],
    [value => { value.slices.push("us") }, /each slice once/],
    [value => { value.slices.pop() }, /eu has metrics but is not a listed slice/],
    [value => { value.slices.push("ap") }, /ap · missing canary/],
    [value => { value.controlRevision = "a17c8f2" }, /same revision/]
  ]
  for (const [edit, pattern] of cases) {
    assert.equal(canary.assess(healthy(edit)).decision, "blocked")
    assert.match(canary.text(healthy(edit)), pattern)
  }
})

test("visual check measures real pixels and locates the change", () => {
  const { assess, text, sample } = visual
  const result = assess(sample())
  assert.equal(result.decision, "regressed")
  const { changed, total, largest, box } = result.screens[0]
  assert.deepEqual({ changed, total, largest, box }, { changed: 2, total: 8, largest: 97, box: { x: 2, y: 0, width: 1, height: 2 } })
  assert.equal(result.screens[1].decision, "within-threshold")
  assert.equal(result.screens[1].box, undefined)
  assert.match(text(sample()), /2 of 8 pixels changed \(25.00%\)[\s\S]*a person accepts or rejects/)
  const uppercase = change(visual, value => { for (const screen of value.screens) screen.candidate.rgba = screen.baseline.rgba.toUpperCase() })
  assert.equal(assess(uppercase).decision, "within-threshold")
})

test("visual thresholds are inclusive for each channel, alpha included", () => {
  const compare = (pixel, count = 1) => visual.assess(change(visual, value => {
    const size = { width: 10, height: 10 }
    value.screens = [{ name: "Panel",
      baseline: { revision: "92d0e88", ...size, rgba: "808080ff".repeat(100) },
      candidate: { revision: "a17c8f2", ...size, rgba: pixel.repeat(count) + "808080ff".repeat(100 - count) } }]
  }))
  assert.equal(compare("828080ff", 100).screens[0].changed, 0)
  for (const pixel of ["838080ff", "807d80ff", "808083ff", "808080fc"]) assert.equal(compare(pixel).screens[0].changed, 1, pixel)
  assert.equal(compare("000000ff", 1).decision, "within-threshold")
  assert.equal(compare("000000ff", 2).decision, "regressed")
})

test("visual check never compares mismatched or incomplete images", () => {
  const cases = [
    [value => { value.screens[0].candidate.revision = "old" }, /candidate is from old/],
    [value => { value.screens[0].baseline.revision = "old" }, /baseline is from old/],
    [value => { value.screens[0].candidate.rgba = value.screens[0].candidate.rgba.slice(8) }, /7 pixels, expected 8/],
    [value => { Object.assign(value.screens[0].candidate, { width: 2, height: 4 }) }, /size changed from 4×2 to 2×4/],
    [value => { value.screens[1].name = value.screens[0].name }, /duplicated/],
    [value => { value.candidateRevision = value.baselineRevision }, /same revision/]
  ]
  for (const [edit, pattern] of cases) {
    const value = change(visual, edit)
    assert.equal(visual.assess(value).decision, "blocked")
    assert.match(visual.text(value), pattern)
  }
})

test("repair needs enough independent clean runs of the candidate", () => {
  const { assess, text, sample } = repair
  assert.deepEqual(assess(sample()), { decision: "validated", passed: 10, reasons: [] })
  assert.match(text(sample()), /about 34.9% of the time. This is evidence, not proof/)
  const cases = [
    [value => { value.runs.pop() }, /9 of 10 required/],
    [value => { value.runs = [] }, /0 of 10 required/],
    [value => { value.runs[3].test = "other" }, /Wrong test: run-4/],
    [value => { value.runs[3].environment = "macos" }, /Wrong environment: run-4/],
    [value => { value.runs[3].revision = "a17c8f2" }, /Wrong revision: run-4/],
    [value => { value.runs[3].runId = "run-1" }, /Duplicate run ID: run-1/],
    [value => { value.runs[3].session = "job-1" }, /Shared session: run-1, run-4/],
    [value => { value.runs[3].attempt = 2 }, /Retry, not an independent run: run-4/],
    [value => { value.candidateRevision = "a17c8f2" }, /known flaky revision/]
  ]
  for (const result of ["failed", "skipped", "cancelled"]) {
    cases.push([value => { value.runs[3].result = result }, new RegExp(result + ": run-4", "i")])
    // Extra passes never outweigh a bad run.
    cases.push([value => { value.runs.push({ ...value.runs[0], runId: "extra", session: "extra", result }) }, new RegExp(result + ": extra", "i")])
  }
  for (const [edit, pattern] of cases) {
    const value = change(repair, edit)
    assert.equal(assess(value).decision, "not-validated")
    assert.match(text(value), pattern)
  }
})

const attributes = tag => Object.fromEntries([...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]))

test("screenshots draw one inert, store-size SVG per requested locale", () => {
  const { assess, text, sample } = screenshots
  const input = sample()
  const { decision, files } = assess(input)
  assert.equal(decision, "generated")
  assert.deepEqual(files.map(file => file.name), ["folio-iphone-en-US.svg", "folio-iphone-de-DE.svg", "folio-iphone-ja-JP.svg"])
  for (const [index, { svg, locale }] of files.entries()) {
    const root = attributes(svg.match(/^<svg [^>]+>/)[0])
    assert.deepEqual([root.width, root.height, root.viewBox, root["xml:lang"]], ["1290", "2796", "0 0 1290 2796", locale])
    assert.deepEqual([...new Set([...svg.matchAll(/<(\w+)/g)].map(match => match[1]))].sort(), ["rect", "svg", "text", "title"])
    assert.ok(!/\son\w+=|href|url\(|style=/i.test(svg))
    const drawn = [...svg.matchAll(/<text[^>]*>([^<]*)/g)].map(match => match[1]).join("").replaceAll(" ", "")
    const { headline, caption, screen } = input.translations[index]
    for (const value of [headline, caption, screen.title, screen.action, ...screen.rows.flatMap(row => [row.label, row.detail])]) {
      assert.ok(drawn.includes(value.replaceAll(" ", "")), value)
    }
    for (const [tag] of svg.matchAll(/<(?:rect|text) [^>]+>/g)) {
      const { x = 0, y = 0, width = 0, height = 0 } = attributes(tag)
      assert.ok(+x >= 0 && +y >= 0 && +x + +width <= 1290 && +y + +height <= 2796, tag)
    }
  }
  // Centered lines balance instead of leaving one word alone.
  assert.match(files[0].svg, />Every idea<\/text><text [^>]+>in one inbox</)
  const lines = text(input).split("\n")
  assert.deepEqual(lines.slice(2), files.flatMap(file => [file.name, file.svg]))
})

test("screenshots mirror right-to-left locales and escape plain text", () => {
  const value = change(screenshots, value => {
    value.locales = ["ar-EG"]
    value.translations = [{ ...value.translations[0], locale: "ar-EG", headline: "كل أفكارك هنا", caption: "Q&A \"now\"" }]
  })
  const [{ svg }] = screenshots.assess(value).files
  assert.match(svg, /direction="rtl"/)
  assert.match(svg, /Q&amp;A &quot;now&quot;/)
  const labels = file => [...file.svg.matchAll(/<text x="(\d+)"[^>]*text-anchor="start"/g)].map(match => +match[1])
  assert.ok(labels({ svg }).every(x => x > 645))
  assert.ok(labels(screenshots.assess(screenshots.sample()).files[0]).every(x => x < 645))
})

test("screenshots export nothing when any locale is incomplete, unsafe or too long", () => {
  const cases = [
    [value => { value.translations.pop() }, /ja-JP has no translation/],
    [value => { value.translations.push({ ...value.translations[0] }) }, /en-US has 2 translations/],
    [value => { value.locales.push("en-US") }, /requested more than once/],
    [value => { value.locales.pop() }, /translated but not requested/],
    [value => { value.locales[0] = value.translations[0].locale = "en-us" }, /not a canonical locale/],
    [value => { value.translations[1].screen.rows.pop() }, /same number/],
    [value => { value.translations[1].headline = "\u200b" }, /blank/],
    [value => { value.translations[1].headline = "abc\u202edef" }, /control characters/],
    [value => { value.translations[1].headline = "Wort ".repeat(30) }, /de-DE headline does not fit in 3 lines/],
    [value => { value.translations[1].screen.rows[0].label = "Donaudampfschifffahrtsgesellschaft" }, /row 1 label does not fit/]
  ]
  for (const copy of ["<script>alert(1)</script>", "a > b", "https://evil.test", "www.evil.test", "javascript:alert(1)", "&lt;b&gt;"]) {
    cases.push([value => { value.app = copy }, /App name contains markup or a URL/])
    cases.push([value => { value.translations[2].screen.rows[1].detail = copy }, /ja-JP row 2 detail contains markup or a URL/])
  }
  for (const [edit, pattern] of cases) {
    const value = change(screenshots, edit)
    const result = screenshots.assess(value)
    assert.equal(result.decision, "blocked")
    assert.deepEqual(result.files, [])
    assert.match(screenshots.text(value), pattern)
    assert.ok(!screenshots.text(value).includes("<svg"))
  }
})

test("schemas reject blank, unbounded, fractional and unknown values", () => {
  rejects(quarantine, value => { value.runs[0].test = " " })
  rejects(quarantine, value => { value.runs[0].test += " " })
  rejects(quarantine, value => { value.runs[0].test = "a\u200bb" })
  rejects(quarantine, value => { value.runs[0].result = "flaky" })
  rejects(quarantine, value => { value.runs = [] })
  rejects(quarantine, value => { value.maxDays = 31 })
  for (const bad of [-1, 1.5, "20", null, Number.MAX_SAFE_INTEGER + 1]) rejects(canary, value => { value.metrics[0].errors = bad })
  rejects(canary, value => { value.slices = [] })
  rejects(canary, value => { value.minRequests = 1 })
  rejects(visual, value => { value.screens[0].candidate.rgba = "zz" })
  rejects(visual, value => { value.screens[0].candidate.rgba += "f" })
  rejects(visual, value => { value.maxChangedBps = 501 })
  rejects(visual, value => { value.screens = [] })
  rejects(repair, value => { value.minRuns = 9 })
  rejects(repair, value => { value.runs[0].attempt = 0 })
  rejects(screenshots, value => { value.colors.accent = 'red" onload="x' })
  rejects(screenshots, value => { value.locales = ['en" onload="x'] })
  rejects(screenshots, value => { value.translations[0].caption = "" })
  rejects(screenshots, value => { value.device = "watch" })
})
