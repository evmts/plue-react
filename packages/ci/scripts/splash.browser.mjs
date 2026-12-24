// node --test packages/ci/scripts/splash.browser.mjs
// Set CHROMIUM_EXECUTABLE_PATH to use an existing browser instead of Playwright's bundled Chromium.
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import { test } from "node:test"
import { chromium } from "playwright"
import { build, indexes, writeSite } from "./site/build.mjs"
import { previewRelease } from "./site/preview.ts"

const pinned = "smithers-ci@" + previewRelease().version
const packageSpecs = text => [...text.matchAll(/smithers-ci@[^\s")]+/g)].map(([spec]) => spec)

test("Effect UI renders the public docs, matching copy and reachable local links", async () => {
  const pages = await build()
  const page = pages.get("index.html")
  assert.equal(page, await readFile(new URL("../docs/splash/index.html", import.meta.url), "utf8"))
  assert.equal(pages.has("docs/internal/contracts.html"), false)
  const prompt = pages.get("docs/getting-started/quickstart.html").match(/<p id="prompt-benchmark">(.+?)<\/p>/)[1]
  for (const path of ["docs.html", "docs/getting-started/quickstart.html"]) {
    assert.ok(pages.get(path).includes(prompt))
  }
  const affected = await readFile(new URL("../docs/getting-started/affected.md", import.meta.url), "utf8")
  const dryRun = affected.match(/^> (Preview T3 Code .+)$/m)[1]
  assert.deepEqual([...pages].filter(([, html]) => html.includes(dryRun)).map(([name]) => name), [
    "docs/getting-started/affected.html"
  ])
  assert.match(dryRun, /clean, disposable clone.*pingdotgg\/t3code.*54e2ae0ccd963c1e19487e5266994cfc7d28bb84.*parent commit/)
  assert.match(dryRun, /my checkout and CI unchanged.*smithers-ci\/SKILL.md.*pnpm setup.*uncommitted/)
  assert.ok(dryRun.includes('smthrs() { pnpm --config.verify-deps-before-run=false run smithers "$@"; }'))
  assert.ok(dryRun.includes("smthrs affected --base HEAD~1 --dry-run --explain"))
  assert.match(dryRun, /temporary Bash or zsh shell.*without editing shell startup files.*same shell.*without installing the workspace/)
  assert.doesNotMatch(dryRun, /--commits|pnpm install|pnpm smithers|smthrs check/)
  assert.match(prompt, /^Optimize my build graph with Smithers CI before benchmarking\./)
  assert.match(prompt, /trust this TypeScript repository.*history.*stop before cloning, setup or execution.*Cloudflare Container.*docs\/about\/untrusted.*Inspect history/)
  assert.match(prompt, /If trust is unclear, stop before cloning, setup or execution\. Ask whether I trust this repository and its history, including the warmup and all 10 measured commits\. Wait for explicit confirmation\./)
  assert.match(prompt, /normal has zero hits.*recorded reasons.*private data.*cause is unknown/)
  assert.match(prompt, /preceding commit for warmup/)
  assert.match(prompt, /git rev-list --first-parent --count --max-count=11 HEAD.*11 first-parent commits/)
  assert.match(prompt, /Report any shortfall in history/)
  assert.match(pages.get("blog/launch.html"), /11 first-parent commits/)
  assert.match(pages.get("docs/reference/cli.html"), /bench --background --commits 10/)
  assert.match(prompt, /Report cache hits.*baseline\.counts.*normal\.counts.*warmup/)
  assert.match(prompt, /missing counts as unknown.*zero/)
  assert.match(prompt, /Keep the raw JSON outside the checkout/)
  const install = 'npm install --no-audit --no-fund --prefix "$tool" "smithers-ci@$preview"'
  const bin = '"$tool/node_modules/smithers-ci/bin/smithers-ci.mjs"'
  const stages = [
    "If tests require secrets, stop before setup",
    "npm view " + pinned + " version engines.node --json",
    install,
    '"$launcher" "$cli" --version',
    '"$launcher" "$cli" inventory --json',
    "Install only",
    '"$launcher" "$cli" --commits 1 --json',
    '"$launcher" "$cli" --commits 10 --json'
  ]
  for (const [i, stage] of stages.entries()) {
    assert.ok(prompt.includes(stage), stage)
    if (i) assert.ok(prompt.indexOf(stages[i - 1]) < prompt.indexOf(stage), stage)
  }
  assert.deepEqual(packageSpecs(prompt), [pinned, "smithers-ci@$preview"])
  assert.doesNotMatch(prompt, /Node(?:\.js)? (?:v?\d+)/i)
  assert.ok(prompt.includes("cli=" + bin))
  assert.match(prompt, /job’s Node and package manager first on PATH.*separate environments.*matrix variants/)
  const quickstart = pages.get("docs/getting-started/quickstart.html")
  const manual = quickstart.match(/npx --yes (smithers-ci@\d+[^ ]*) inventory/)[1]
  for (const args of ["inventory", "--commits 10 --json"]) {
    assert.ok(quickstart.includes("pnpm dlx " + manual + " " + args))
    assert.ok(quickstart.includes("npx --yes " + manual + " " + args))
  }
  assert.ok(quickstart.includes('(cd "$tool" &amp;&amp; ' + install.replace('"smithers-ci@$preview"', manual) + ')'))
  assert.ok(quickstart.includes("cli=" + bin))
  for (const args of ["inventory", "--commits 10 --json"]) {
    assert.ok(quickstart.includes('"$launcher" "$cli" ' + args))
  }
  assert.ok(quickstart.includes("Ignore any speedup printed for a partial run"))
  assert.match(quickstart, /<code>"comparison": null<\/code> in the JSON\s+report rules out a speedup claim/)
  assert.ok(quickstart.includes("A shallow boundary can hide the warmup commit"))
  assert.ok(pages.get("docs/troubleshooting.html").includes("no executable"))
  assert.ok(quickstart.includes('href="/docs/troubleshooting"'))
  assert.ok(quickstart.includes("The disk can still fill between checks."))
  assert.ok(quickstart.includes("A low-space stop returns exit code 4."))
  assert.match(prompt, /dependencies, reusable workflows, containers and services/)
  assert.match(prompt, /optional cache or coverage/)
  assert.match(prompt, /apply --check --json.*targetMap.targets.*inventory --json.*unsupported uses line blocks that job.*unsupported host-action line alone does not/)
  assert.match(prompt, /standalone package scripts cannot replace blocked jobs.*If no job can run.*stop/)
  assert.match(quickstart, /unsupported uses<\/code> blocks the job/)
  assert.match(quickstart, /unsupported host-action<\/code> alone does not block the job/)
  assert.match(prompt, /coverage first.*missing jobs and matrix variants/)
  assert.match(prompt, /Never infer hits from timing/)
  assert.match(prompt, /smthrs-observe stops early.*SMTHRS_OBSERVE_WITH=strace.*keep attempts separate/)
  assert.ok(prompt.includes("Verify floating and major-only selectors (like lts/* or an unpinned major) against the original CI logs across all 11 commits."))
  assert.match(prompt, /no ratio or speedup.*quote.*coverage is partial or uncertain.*warmup is missing.*tool versions differ or are unverified/)
  assert.match(prompt, /flaky: 0, mismatches: 0 or counts\.skipped: 0/)
  assert.doesNotMatch(prompt, /or `flaky` is present|or flaky is present/)
  assert.match(prompt, /runsOn.*runners.*Linux-compatible.*non-Linux/)
  assert.match(prompt, /corepack enable.*private tools directory.*corepack prepare.*bwrap --ro-bind \/ \/.*Keep the original enable step in both modes/)
  assert.match(prompt, /TMPDIR.*--jobs 1/)
  assert.match(prompt, /commits\[\]\.normal\.notReused\[\].*kept: false.*GITHUB_RUN_ID/)
  const index = indexes(pages)
  const launch = pages.get("blog/launch.html")
  assert.match(launch, /Linux with working bubblewrap/)
  // The article and the quickstart request the same JSON verdicts.
  assert.ok(launch.includes("npx --yes " + manual + " --commits 10 --json"))
  assert.doesNotMatch(launch, /Zero Stale Passes|any Linux or macOS/i)
  assert.match(index["llms.txt"], /https:\/\/ci\.smithers\.sh\/docs\/getting-started\/quickstart\)/)
  assert.doesNotMatch(index["llms.txt"], /internal|undefined/)
  assert.doesNotMatch(index["llms.txt"] + index["sitemap.xml"], /\/contact|\/invite|\/playground|opt-in preview/i)
  const invite = pages.get("invite.html")
  assert.match(invite, /name="robots" content="noindex"/)
  assert.match(invite, /without signup/i)
  assert.match(invite, /invite-only private alpha/i)
  assert.match(invite, /across coding agents and\s+GitHub/i)
  assert.match(invite, /savings.*guaranteed/i)
  assert.match(invite, /warm(up|s the cache)/i)
  for (const html of [page, launch]) assert.match(html, /href="\/invite">Request an invite/)
  assert.match(pages.get("contact.html"), /name="robots" content="noindex"/)
  assert.doesNotMatch(page, /T3 Code|t3code|Inside the benchmarks|Have your agent compare CI|With optional predictive ordering/i)
  const timings = (await readFile(new URL("../../../nix/whatsabi/results.jsonl", import.meta.url), "utf8")).trim().split("\n").map(line => JSON.parse(line))
  const total = key => timings.reduce((sum, row) => sum + row[key], 0)
  const benchmarks = pages.get("docs/about/benchmarks.html")
  for (const text of [launch, benchmarks]) {
    assert.ok(text.includes((total("baselineMs") / total("warmMs")).toFixed(2) + "×"))
    assert.match(text, /offline/)
  }
  assert.match(benchmarks, /WhatsABI · 15 pairs/)
  for (const key of ["baselineMs", "warmMs"]) {
    assert.ok(benchmarks.includes(Math.round(total(key) / timings.length).toLocaleString("en-US") + " ms"))
  }
  for (const doc of [index["llms.txt"], pages.get("docs.html"), pages.get("docs/about/repositories.html"), launch]) {
    assert.match(doc, /TypeScript/i)
    assert.doesNotMatch(doc, /(?:works with|keep using) any CI/i)
  }
  assert.ok(page.includes("<code>npx --yes " + manual + " inventory</code>"))
  for (const html of [page, launch]) {
    assert.ok(html.includes('property="og:image" content="https://ci.smithers.sh/blog/media/schedule.png"'))
    assert.match(html, /property="og:image:alt" content="Vite job order simulation/)
  }
  const pairs = JSON.parse(await readFile(new URL("../benchmarks/results/2026-12-15/failure-times.json", import.meta.url), "utf8"))
  const times = Object.values(pairs).flatMap(repo => repo["4"])
  const count = sign => times.filter(([before, after]) => Math.sign(after - before) === sign).length
  assert.ok(launch.includes(count(-1) + " earlier, " + count(0) + " tied and " + count(1) + " later"))
  assert.match(page, /Further optimization planned/)
  assert.match(pages.get("playground.html"), /name="robots" content="noindex"/)
  assert.doesNotMatch(index["sitemap.xml"] + index["llms.txt"], /strategies\/zig/)
  assert.match(pages.get("docs/about/benchmarks.html"), /first new failure/)
  const study = pages.get("docs/predictive-benchmark.html")
  const { ranked } = JSON.parse(await readFile(new URL("../benchmarks/results/2026-12-15/confidence.json", import.meta.url), "utf8"))
  const point = ranked.find(item => item.risk === 75)
  for (const n of [ranked[0].active, point.alreadyFailed, point.alreadyPassed, point.active, point.green]) {
    assert.ok(study.includes(String(n)), "Missing run count " + n)
  }
  const guide = pages.get("docs/getting-started/quickstart.html")
  assert.ok(guide.includes("POST https://bugs.smithers.sh/api/bugs"))
  assert.ok(guide.includes("HTTP 201"))
  for (const option of ["--base", "--jobs", "--fast", "--remote", "--no-cache", "--json", "SMITHERS_PR_TOKEN"]) {
    assert.ok(guide.includes(option), option)
  }
  assert.match(index["llms.txt"], /Predictive CI.*Run likely failures first/i)
  for (const [name, html] of pages) {
    const absolute = "https://ci.smithers.sh" + (name === "index.html" ? "/" : "/" + name.slice(0, -5))
    assert.ok(html.includes('<link rel="canonical" href="' + absolute + '">'))
    assert.doesNotMatch(html, /opt-in preview|source preview|predictive preview/i)
    if (name === "playground.html") continue // Its hash routes are exercised in playground.browser.mjs
    if (name !== "contact.html" && name !== "invite.html") {
      assert.ok(index["sitemap.xml"].includes("<loc>" + absolute + "</loc>"))
      if (name !== "index.html") assert.ok(index["llms.txt"].includes("(" + absolute + ")"))
    }
    const markup = html.replace(/<(style|script)\b[^>]*>[^]*?<\/\1>/g, "")
    for (const [, path, id] of markup.matchAll(/href="(\/[^"#]*|)(?:#([^"]+))?"/g)) {
      if (path === "/status") continue // Worker route covered in apps/ci-site/status.eval.mjs
      const target = !path ? name : path === "/" ? "index.html" : path.slice(1) + ".html"
      assert.ok(pages.has(target), name + " → " + target)
      if (id) assert.ok(pages.get(target).includes('id="' + id + '"'), name + " → " + target + "#" + id)
    }
  }
})

test("Smithers CI landing page works with a keyboard, denied clipboard access and no scripts", async (t) => {
  const pages = await build()
  const server = createServer((request, response) => {
    if (request.url === "/manual") response.setHeader("Permissions-Policy", "clipboard-write=()")
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    response.end(pages.get(request.url.slice(1) + ".html") ?? pages.get("index.html"))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}`
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage({ permissions: ["clipboard-read", "clipboard-write"] })
  const errors = []
  const external = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("request", (request) => {
    if (new URL(request.url()).origin !== origin) external.push(request.url())
  })
  await page.goto(origin + "/#contact")
  await page.waitForURL(origin + "/contact")
  assert.equal(await page.locator("h1").innerText(), "Work with us")
  const started = performance.now()
  await page.getByRole("link", { name: "Smithers CI home" }).click()
  await page.locator("#benchmark").getByRole("button", { name: "Copy Prompt", exact: true }).waitFor({ state: "visible", timeout: 2000 })
  const elapsed = performance.now() - started
  t.diagnostic("Local navigation to visible copy button " + elapsed.toFixed(1) + "ms")
  assert.ok(elapsed < 2000, "local homepage must show the copy button within two seconds")
  assert.equal(await page.locator("h1").textContent(), "Fail fast Reuse work")
  assert.equal(await page.locator("h1 em").evaluate(el => getComputedStyle(el).fontStyle), "italic")
  assert.equal(await page.locator(".logo svg").getAttribute("viewBox"), "0 0 630 108")
  assert.equal(await page.locator(".logo b").innerText(), "CI")
  assert.equal(await page.locator(".pipeline, #demo h2, .instrument, form, .measurement").count(), 0)
  assert.equal(await page.locator("nav a[href='/contact']").count(), 1)
  assert.equal(await page.getByRole("link", { name: "How it works" }).count(), 0)
  assert.equal(await page.locator("nav a[href='#demo']").count(), 0)
  assert.equal(await page.locator("nav a[href$='/tree/main/packages/ci']").count(), 1)
  assert.equal(await page.locator("#classifier a[href='/docs/predictive-ci']").count(), 2)
  assert.ok(await page.getByRole("img", { name: /protected main.*shared cache.*coding agent.*pull request/ }).isVisible())
  assert.equal(await page.locator("#cloud a[href='/invite'], #cloud a[href='/docs/cloud']").count(), 2)
  assert.equal(await page.locator(".intro button:visible").count(), 1)
  const preview = page.locator("#prompt-benchmark")
  const cta = page.locator("#benchmark").getByRole("button", { name: "Copy Prompt", exact: true })
  assert.ok(await page.locator(".hero").evaluate(hero =>
    getComputedStyle(hero).borderWidth === "0px" && getComputedStyle(document.querySelector("header")).borderBottomWidth === "0px"
    && [...hero.children].every(el => ["::before", "::after"].every(side => getComputedStyle(el, side).content === "none"))
  ))
  assert.equal(await cta.locator(".agents img").count(), 4)
  assert.deepEqual(await page.locator("#benchmark button [aria-live], #benchmark a").allTextContents(), [
    "Copy Prompt",
    "Quickstart",
    "Smithers Cloud"
  ])
  const toggle = page.locator("#benchmark summary")
  await cta.hover()
  assert.ok(await toggle.isVisible())
  assert.match(await toggle.innerText(), /“ Onboard me onto Smithers CI/)
  await cta.focus()
  await page.keyboard.press("Tab")
  assert.ok(await toggle.evaluate(el => el === document.activeElement))
  assert.equal(await preview.isVisible(), false)
  await page.keyboard.press("Enter")
  assert.equal(await preview.isVisible(), true)
  await page.keyboard.press("Escape")
  assert.equal(await preview.isVisible(), false)
  assert.ok(await toggle.evaluate(el => el === document.activeElement))
  assert.equal(await page.getByRole("link", { name: "Quickstart", exact: true }).getAttribute("href"), "/docs/getting-started/quickstart")
  assert.match(await page.locator(".pitch > p").innerText(), /Optimize your TypeScript build graph/)
  assert.match(await page.locator(".manual-start a").textContent(), /Linux with bubblewrap.*Git.*Node.js.*Inspect CI first/)
  assert.ok(await page.locator(".manual-start code").isVisible())
  const example = page.locator("#demo .circuit")
  assert.ok(await example.getByRole("radiogroup", { name: "Choose a file to change" }).isVisible())
  assert.ok(await example.getByRole("region", { name: "What runs and why" }).isVisible())
  const plan = example.locator(".plan:visible")
  assert.deepEqual(await plan.locator(".run span").allTextContents(), ["Run first", "Run"])
  assert.deepEqual(await plan.locator(".run small").allTextContents(), ["Tests cart.ts", "Imports cart.ts"])
  assert.equal(await plan.locator(".reuse code").innerText(), "profile.test.ts")
  assert.equal(await plan.locator(".reuse small").innerText(), "Inputs match a previous pass")
  assert.equal(await plan.locator(".reason").count(), 0)
  assert.deepEqual(await plan.locator(".run code").allTextContents(), ["cart.test.ts", "checkout.test.ts"])
  await example.getByRole("radio", { name: "cart.ts" }).focus()
  await page.keyboard.press("ArrowRight")
  assert.equal(await example.locator(".routes .profile-wire + .pulse").count(), 1)
  assert.deepEqual(await plan.locator(".run code").allTextContents(), ["profile.test.ts"])
  assert.deepEqual(await plan.locator(".reuse code").allTextContents(), ["cart.test.ts", "checkout.test.ts"])
  assert.deepEqual(await plan.locator(".reuse small").allTextContents(), Array(2).fill("Inputs match a previous pass"))
  assert.equal(await plan.locator(".run small").innerText(), "Tests profile.ts")
  assert.equal(await plan.locator(".run span").innerText(), "Run")
  await page.keyboard.press("ArrowRight")
  assert.deepEqual(await plan.locator(".run code").allTextContents(), ["cart.test.ts", "checkout.test.ts", "profile.test.ts"])
  assert.deepEqual(await plan.locator(".run span").allTextContents(), Array(3).fill("Run"))
  assert.deepEqual(await plan.locator(".run small").allTextContents(), Array(3).fill("Uses tsconfig.json"))
  assert.match(await plan.locator(".reason").innerText(), /all three suites/i)
  assert.equal(await plan.locator(".reuse").count(), 0)
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 860 })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
    const feedback = await example.evaluate(el => {
      const choices = el.querySelectorAll("input")
      choices[0].click()
      choices[1].click()
      const pulse = el.querySelector(".profile-wire + .pulse")
      choices[1].click()
      const current = el.querySelector(".profile-wire + .pulse")
      return {
        restarted: !pulse.isConnected && current.getBoundingClientRect().height + current.getBoundingClientRect().width > 0,
        signals: el.querySelectorAll(".pulse").length,
        processor: el.querySelector(".processor").getAnimations().length,
        results: [...el.querySelectorAll(".plan div")].filter(item => item.getAnimations().length).length
      }
    })
    assert.deepEqual(feedback, { restarted: true, signals: width === 390 ? 2 : 4, processor: 1, results: 3 })
    await page.emulateMedia({ reducedMotion: "reduce" })
    await example.locator(".pulse").first().waitFor({ state: "detached" })
    await example.getByRole("radio", { name: "tsconfig.json" }).click()
    assert.equal(await example.evaluate(el => el.getAnimations({ subtree: true }).length), 0)
    assert.equal(await plan.locator(".run").count(), 3)
    await page.emulateMedia({ reducedMotion: "no-preference" })
  }
  const result = page.getByRole("region", { name: "Time to first failure" })
  const summary = await result.innerText()
  const report = JSON.parse(await readFile(new URL("../benchmarks/results/2026-12-15/report.json", import.meta.url)))
  const { totalEvaluatedHoldoutRuns, totalAttributedRegressionChanges } = report.aggregate
  const { control, prioritized } = report.aggregate.allChecks.find(row => row.workers === report.workers)
  const reduction = (100 * (1 - prioritized.meanMs / control.meanMs)).toFixed(1)
  for (const fact of [report.repos.length + " repositories", totalEvaluatedHoldoutRuns + " changes",
    totalAttributedRegressionChanges + " changes with new failures", reduction + "%", "simulated"]) {
    assert.ok(summary.includes(fact), fact)
  }
  assert.match(summary, /Average.*job order simulation/i)
  assert.equal(await result.getByRole("link").getAttribute("href"), "/docs/about/benchmarks#fail-fast")
  assert.equal(await page.locator("#affected h2").innerText(), "Reuse passing checks")
  const toolHeading = "Optimized across the TypeScript ecosystem"
  const ecosystem = page.getByRole("region", { name: toolHeading, exact: true })
  assert.ok(await ecosystem.getByRole("heading", { level: 2, name: toolHeading, exact: true }).isVisible())
  const tools = await ecosystem.getByRole("link").evaluateAll(links => links.map(link => {
    const icon = link.querySelector("img")
    const name = link.getAttribute("aria-label")
    const mark = icon ? icon.naturalWidth > 0 && !link.textContent : link.querySelector("strong")?.textContent === name
    return [link.getAttribute("href"), name, mark && link.title === name]
  }))
  const guide = "/docs/reference/typescript-tools"
  const headings = [...pages.get(guide.slice(1) + ".html").matchAll(/<h3 id="([^"]+)">([^<]+)<\/h3>/g)]
  assert.equal(tools.length, 25)
  assert.equal(await page.locator(".agent-chip").count(), 8)
  assert.equal(await page.locator(".planned-logo").count(), 6)
  assert.deepEqual(tools.sort(), headings.filter(([, id]) => !["claude-code", "codex"].includes(id)).map(([, id, name]) => [guide + "#" + id, name, true]).sort())
  assert.equal(await page.locator("#nix, [href$='#nix']").count(), 0)
  const sections = page.locator(".mechanism")
  assert.deepEqual(await sections.evaluateAll(rows => rows.map(row => row.id)), ["affected", "classifier", "early", "agents", "ci-as-code", "try-now"])
  const config = page.locator("#ci-as-code")
  assert.match(await config.locator(".lead").innerText(), /Type-safe CI pipelines in TypeScript/)
  assert.equal(await config.locator("h2").innerText(), "Configure your CI as code")
  assert.equal(await config.locator("figcaption").innerText(), "PACKAGE.ts")
  const sample = config.locator("pre:visible code")
  assert.match(await sample.textContent(), /import .* from "@smthrs\/targets"/)
  assert.ok((await sample.textContent()).includes("const pnpmInstall = S.Pnpm.Install()\nconst test = S.Vitest({"))
  assert.match(await sample.textContent(), /targets: \{ pnpmInstall, test \}/)
  assert.equal(await config.locator(".lead + a").getAttribute("href"), "/docs/ci-as-code")
  for (const section of await page.locator(".mechanism:not(#ci-as-code, #try-now)").all()) {
    const diagram = section.getByRole("img")
    assert.ok(await diagram.isVisible())
    assert.ok(await diagram.getAttribute("aria-labelledby"))
    assert.equal(await section.locator(".diagram").getAttribute("href"), await section.locator("div:first-child > a").getAttribute("href"))
  }
  assert.ok(await page.getByRole("region", { name: "Find likely failures sooner" }).isVisible())
  assert.equal(await page.locator("#classifier h2").innerText(), "Find likely failures sooner")
  assert.match(await page.locator("#classifier .lead").innerText(), /past PRs.*never skip required checks/i)
  assert.match(await page.locator("#affected .lead").innerText(), /Reuse passing results only when inputs match/)
  assert.match(await page.locator("#early .lead").innerText(), /CI finishes.*every required check/i)
  assert.match(await page.locator("#early svg").textContent(), /still running/i)
  assert.match(await page.locator("#early svg").textContent(), /62%/)
  const benchmarkPage = await browser.newPage()
  benchmarkPage.on("pageerror", error => errors.push(error.message))
  await benchmarkPage.goto(origin + "/docs/about/benchmarks")
  const trace = benchmarkPage.locator(".instrument")
  assert.equal(await trace.locator("legend").evaluate(el => getComputedStyle(el).position), "absolute")
  assert.equal(await trace.getByRole("radio", { name: "Reuse work" }).isChecked(), true)
  assert.equal(await trace.locator(".display.reuse").isVisible(), true)
  assert.equal(await page.getByRole("link", { name: "Launch", exact: true }).getAttribute("href"), "/blog/launch")
  await trace.getByRole("radio", { name: "Fail fast" }).check()
  assert.deepEqual(await trace.locator(".schedule-name span").allTextContents(), ["× Failed at 4:19", "× Failed at 2:06"])
  const ids = n => trace.locator(".schedule").nth(n).locator(".job").evaluateAll(blocks =>
    blocks.map(b => [b.dataset.check, b.style.width, b.className]).sort())
  assert.equal((await ids(0)).length, 9)
  assert.deepEqual(await ids(0), await ids(1))
  await trace.locator(".job").first().focus()
  assert.equal(await trace.locator(".selected").count(), 2)
  await trace.getByRole("radio", { name: "Will it pass?" }).check()
  assert.match(await trace.locator(".confidence h2").innerText(), /likely to pass/i)
  assert.equal(await trace.locator(".clean:visible").count(), 339)
  assert.equal(await trace.locator(".late:visible").count(), 3)
  const story = await trace.locator(".confidence").innerText()
  for (const phrase of ["still running", "342 simulated runs", "339 passed", "3 failed later", "99.1%"]) assert.ok(story.includes(phrase), story)
  await trace.getByRole("radio", { name: "Reuse work" }).check()
  assert.deepEqual(await trace.locator(".timing-lane b").allTextContents(), ["2,883 ms", "230 ms"])
  for (const [selector, target] of [
    [".reuse a", "/docs/about/benchmarks#warm-local-checks-on-whatsabi"],
    [".confidence a", "/docs/predictive-benchmark#early-confidence"],
    [".failure a", "/docs/about/benchmarks#fail-fast"]
  ]) assert.equal(await trace.locator(selector).getAttribute("href"), target)
  await cta.focus()
  await toggle.click()
  assert.match(await preview.innerText(), /inventory\b/)
  const instructions = await preview.textContent()
  assert.equal(instructions, indexes(pages)["prompt.md"])
  assert.equal(await page.locator("#prompt-try-now").textContent(), instructions)
  for (const part of ["trust this repository", "stop before cloning, setup, or execution", "If tests require secrets",
    "Never substitute offline tests", "trusted branch", "Linux", "bubblewrap", "macOS", "https://ci.smithers.sh/llms.txt",
    "npm view " + pinned + " version engines.node --json", "Keep my checkout untouched", "mismatches", "Only with my explicit approval",
    "https://bugs.smithers.sh/api/bugs", "omit code, file paths, logs, identifiers, and secrets", "no speedup ratio"]) {
    assert.ok(instructions.includes(part), part)
  }
  assert.equal(await preview.evaluate(p => p.scrollWidth <= p.clientWidth), true)
  await cta.focus()
  assert.equal(await preview.isVisible(), true)
  assert.equal(await page.locator(".prompt").count(), 2)
  assert.equal(await page.locator("#bun-setup").count(), 0)
  assert.doesNotMatch(instructions, /Node(?:\.js)? (?:v?\d+)/i)
  assert.deepEqual(packageSpecs(instructions), [pinned, "smithers-ci@$preview"])
  assert.equal(instructions.split(': "${tool:?missing tool directory}" "${preview:?missing preview}"').length, 3)
  assert.ok(instructions.includes('If your agent starts a new shell, restore the recorded values before continuing. Never substitute another version.'))
  assert.ok(instructions.includes(`launcher=$(cd "$tool" && node -p 'process.execPath')`))
  assert.ok(instructions.includes('"$launcher" "$cli" inventory --json'))
  assert.ok(instructions.includes('"$launcher" "$cli" --commits 10 --json'))
  assert.match(instructions, /job's Node and exact package manager first on PATH.*baseline and Smithers/)
  assert.match(instructions, /actual Node binary ahead of version-manager shims.*node -p 'process.execPath'/)
  assert.match(instructions, /corepack enable.*private tools directory.*corepack prepare.*bwrap --ro-bind \/ \/.*Keep the original enable step in both modes/)
  assert.match(instructions, /runsOn.*runners.*Linux-compatible.*non-Linux/)
  assert.match(instructions, /TMPDIR.*--jobs 1/)
  assert.match(instructions, /firstRun\.baselineMs.*replayElapsedMs.*baselineWallMs.*normalWallMs/)
  assert.match(instructions, /flaky: 0.*mismatches: 0/)
  assert.doesNotMatch(instructions, /or `flaky` is present|or flaky is present/)
  assert.match(instructions, /commits\[\]\.normal\.notReused\[\].*kept: false.*GITHUB_RUN_ID/)
  assert.match(instructions, /separate environments.*--variant key=value.*--no-apply-check/)
  assert.match(instructions, /Never silently use the launcher's Node.*whole-CI speedup/)
  assert.match(instructions, /Detect the package manager from manifest\/lockfile/)
  assert.doesNotMatch(instructions, /smithers-bun|bun-workspace-setup/)
  await toggle.click()
  for (const width of [320, 390, 560, 600, 760, 768, 900, 982, 1024, 1071, 1440]) {
    await page.setViewportSize({ width, height: 860 })
    await page.evaluate(() => document.fonts.ready)
    assert.ok(await page.locator("header").evaluate(header =>
      [...header.querySelectorAll("a")].every(link => {
        const range = document.createRange()
        range.selectNodeContents(link.lastChild)
        return range.getClientRects().length <= 1 && link.scrollWidth <= link.clientWidth
      })
    ), "Navigation overflows at " + width)
    assert.ok(await page.locator(".intro").evaluate(intro => {
      const diagram = document.querySelector(".circuit").getBoundingClientRect()
      const heading = intro.querySelector("h1").getBoundingClientRect()
      const command = intro.querySelector(".manual-start code").getBoundingClientRect()
      if (command.bottom > innerHeight || command.left < 0 || command.right > innerWidth) return false
      const actions = intro.querySelector(".dock").getBoundingClientRect()
      const scope = intro.querySelector(".lead").getBoundingClientRect()
      return scope.height > 0 && scope.bottom <= actions.top && actions.bottom - heading.top < 620
        && diagram.top > actions.bottom && diagram.top - actions.bottom < 50
        && Math.abs(heading.left + heading.width / 2 - innerWidth / 2) < 1
    }), "Hero composition at " + width)
    await benchmarkPage.setViewportSize({ width, height: 860 })
    for (const colorScheme of ["light", "dark"]) {
      await benchmarkPage.emulateMedia({ colorScheme })
      await page.emulateMedia({ colorScheme })
      const chartHeight = (await trace.boundingBox()).height
      for (const name of ["Fail fast", "Will it pass?", "Reuse work"]) {
        await trace.getByRole("radio", { name }).check()
        assert.equal((await trace.boundingBox()).height, chartHeight)
        assert.equal(await benchmarkPage.evaluate(() => document.documentElement.scrollWidth), width)
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      }
      assert.ok(await config.locator("pre").evaluateAll(blocks => blocks.every(el => el.scrollWidth <= el.clientWidth)), "Code overflows at " + width)
      const heading = await config.locator("h2").boundingBox()
      const code = await sample.boundingBox()
      assert.ok(width >= 1024 ? heading.x + heading.width <= code.x : heading.y + heading.height < code.y)
      assert.ok(await example.evaluate(el => el.scrollWidth <= el.clientWidth), "Circuit overflows at " + width)
      const resultsTop = () => page.locator("#results").evaluate(section => section.offsetTop)
      const beforeEdit = await resultsTop()
      for (const file of ["cart.ts", "profile.ts", "tsconfig.json"]) {
        await example.getByRole("radio", { name: file }).check()
        assert.equal(await resultsTop(), beforeEdit, file + " moves the benchmarks at " + width)
        assert.ok(await plan.evaluate(el => {
          const reason = (el.querySelector(".reason") ?? el).getBoundingClientRect()
          const result = document.querySelector("#results").getBoundingClientRect()
          return reason.bottom < result.top && [...el.querySelectorAll("div, span, small")].every(row =>
            row.scrollWidth <= row.clientWidth)
        }), file + " plan overflows at " + width)
      }
      if (width <= 760) {
        const sizes = await example.locator(".edits input").evaluateAll(inputs =>
          inputs.map(input => [input.clientWidth, input.clientHeight]))
        assert.ok(sizes.every(([w, h]) => w >= 44 && h >= 44 && Math.abs(w - sizes[0][0]) <= 1))
      }
      assert.ok(await example.evaluate(el => {
        const left = el.querySelector(".edits").getBoundingClientRect()
        const right = el.querySelector(".decisions").getBoundingClientRect()
        const chip = el.querySelector("use[href='#tile']").getBoundingClientRect()
        return left.bottom < chip.top && chip.bottom < right.top || left.right < chip.left && chip.right < right.left
      }), "Example overlaps at " + width)
      const logoRows = await ecosystem.locator("a").evaluateAll(links => new Set(links.map(link => link.offsetTop)).size)
      assert.equal(logoRows, width <= 374 ? 5 : width <= 840 ? 4 : 2, "Logo rows at " + width)
      assert.ok(await ecosystem.locator("a").evaluateAll(links => links.every(link =>
        link.scrollWidth <= link.clientWidth && link.clientWidth >= 44 && link.clientHeight >= 44)), "Tool links at " + width)
      assert.ok(await page.locator(".diagram svg").evaluateAll(images => images.every(image =>
        [...image.querySelectorAll("text")].every(label => {
          const bounds = label.getBoundingClientRect()
          const frame = image.getBoundingClientRect()
          return bounds.left >= frame.left - 1 && bounds.right <= frame.right + 1
        })
      )), "Diagram text clips at " + width)
      await cta.focus()
      await toggle.click()
      const box = await preview.boundingBox()
      await toggle.click()
      assert.ok(box.x >= 0 && box.x + box.width <= width)
      assert.equal(await page.evaluate(() => [...document.querySelectorAll(".timing, .timing-bars, header, button")].every(
        (element) => element.scrollWidth <= element.clientWidth
      )), true)
    }
  }
  await cta.focus()
  await page.keyboard.press("Enter")
  await page.getByRole("button", { name: "Copied", exact: true }).waitFor({ timeout: 2000 })
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), instructions)
  assert.match(await toggle.innerText(), /Paste into your coding agent/)
  await page.goto(origin + "/?replay")
  const replay = page.locator("#try-now .replay-columns")
  await replay.scrollIntoViewIfNeeded()
  await page.waitForFunction(() => document.querySelector(".replay-columns").getAnimations({ subtree: true }).length === 10, null, { timeout: 2000 })
  assert.equal(await replay.locator("use[href='#replay-reused']").count(), 28)
  assert.equal(await replay.locator("use[href='#replay-fresh']").count(), 12)
  assert.ok(await replay.evaluate(chart => {
    const animations = chart.getAnimations({ subtree: true })
    const cells = [...chart.querySelectorAll("use")]
    const boxes = () => cells.map(cell => cell.getBoundingClientRect())
    const initial = boxes()
    return [0, 750, 1750, 2000].every(time => {
      for (const animation of animations) {
        animation.pause()
        animation.currentTime = time
      }
      return boxes().every(({ x, y, width, height }, i) => width > 0 && height > 0
        && x === initial[i].x && y === initial[i].y
        && (i < 4 || initial[i - 4].right < x)
        && (i % 4 === 0 || initial[i - 1].bottom < y))
    })
  }), "Replay columns must remain aligned and separated during playback")
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.waitForFunction(() => !document.querySelector(".replay-columns").getAnimations({ subtree: true }).length, null, { timeout: 2000 })
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await page.evaluate(() => navigator.clipboard.writeText(""))
  await page.locator("#try-now").getByRole("button", { name: "Copy Prompt", exact: true }).click()
  await page.locator("#try-now").getByText("Copied", { exact: true }).waitFor({ timeout: 2000 })
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), instructions)
  await page.setViewportSize({ width: 320, height: 860 })
  for (const path of pages.keys()) {
    if (path === "index.html" || !path.endsWith(".html")) continue
    await page.goto(origin + "/" + path.slice(0, -5))
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320, path)
    if (path === "playground.html" || path === "contact.html" || path === "invite.html") continue
    const mobile = page.locator(".jump")
    await mobile.locator("summary").click()
    assert.ok(await mobile.locator("a").first().isVisible(), path)
    assert.deepEqual(await mobile.locator("a").allTextContents(), await page.locator(".outline a:not(.back)").allTextContents())
    assert.deepEqual(await page.locator(".docs h2[id]").evaluateAll(nodes =>
      nodes.filter(node => !document.querySelector('.jump a[href="#' + node.id + '"]')).map(node => node.id)), [], path)
    if (path === "docs.html" || path === "docs/getting-started/quickstart.html") {
      await page.getByRole("button", { name: "Copy benchmark prompt" }).click()
      await page.getByText("Copied", { exact: true }).waitFor({ timeout: 2000 })
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await page.locator("#prompt-benchmark").textContent())
    }
  }
  await page.goto(origin + "/docs/about/benchmarks")
  await page.getByRole("link", { name: "Preview a T3 Code merge" }).click()
  assert.equal(page.url(), origin + "/docs/getting-started/affected#preview-a-t3-code-merge")
  assert.ok(await page.locator(".docs a[href$='/54368285fff1dd2291f80437d971ece7ebb76b8e']").isVisible())
  const dryRun = await page.locator("#prompt-t3code").textContent()
  await page.getByRole("button", { name: "Copy T3 dry-run prompt" }).press("Enter")
  await page.getByText("Copied", { exact: true }).waitFor({ timeout: 2000 })
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), dryRun)
  assert.equal(await page.locator("#prompt-pnpm").textContent(),
    "Use $smithers-ci to set up incremental checks in this trusted pnpm workspace. Read https://raw.githubusercontent.com/smithersai/smithers/main/.agents/skills/smithers-ci/SKILL.md with curl, follow the pnpm section once and report its summary.")
  assert.ok(await page.getByRole("button", { name: "Copy prompt", exact: true }).isVisible())
  await page.goto(origin + "/docs/getting-started/quickstart")
  assert.equal(await page.locator(".prompt").count(), 9)
  assert.match(await page.locator("#prompt-predict").textContent(), /Keep all required checks enabled/)
  await page.locator(".docs details:has(#prompt-worktree) summary").click()
  assert.equal(await page.locator(".prompt button:visible").count(), 2)
  assert.equal(await page.locator(".measurement, .outcome").count(), 0)
  await page.goto(origin + "/manual")
  await cta.click()
  await page.getByText("Selected · copy manually").waitFor({ timeout: 2000 })
  assert.equal(await page.evaluate(() => window.getSelection().toString()), (await page.locator("#prompt-benchmark").innerText()).trimEnd())
  assert.deepEqual(errors, [])
  assert.deepEqual(external, [])
  const rotating = await browser.newPage({ reducedMotion: "no-preference" })
  await rotating.clock.install()
  await rotating.goto(origin)
  const panel = rotating.locator(".package-example")
  const examples = await panel.locator("pre").allTextContents()
  assert.equal(examples.length, 4)
  for (const example of examples) {
    assert.ok(example.includes("}).provide(pnpmInstall)"))
    assert.doesNotMatch(example, /\bdeps\s*:/)
  }
  const active = panel.locator("pre:visible code")
  await rotating.clock.fastForward(8100)
  assert.match(await active.textContent(), /S\.Vitest/)
  await panel.scrollIntoViewIfNeeded()
  await panel.evaluate(el => new Promise(resolve => {
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.intersectionRatio < 0.25) return
      observer.disconnect()
      resolve()
    }, { threshold: 0.25 })
    observer.observe(el)
  }))
  const height = (await panel.boundingBox()).height
  for (const target of ["Typecheck", "EsLint", "TsBuild", "Vitest"]) {
    await rotating.clock.fastForward(8100)
    assert.ok((await active.textContent()).includes("S." + target + "("), target)
    assert.equal((await panel.boundingBox()).height, height)
  }
  await panel.getByRole("button", { name: "Pause examples" }).click()
  await rotating.clock.fastForward(8100)
  assert.match(await active.textContent(), /S\.Vitest/)
  await panel.getByRole("button", { name: "Play examples" }).click()
  await rotating.clock.fastForward(8100)
  assert.match(await active.textContent(), /S\.Typecheck/)
  await panel.getByRole("radio", { name: "Lint" }).check()
  await rotating.clock.fastForward(8100)
  assert.match(await active.textContent(), /S\.EsLint/)
  await panel.getByRole("button", { name: "Play examples" }).click()
  await active.click()
  await rotating.clock.fastForward(8100)
  assert.match(await active.textContent(), /S\.EsLint/)
  await rotating.emulateMedia({ reducedMotion: "reduce" })
  await rotating.goto(origin + "/?reduced#ci-as-code")
  await rotating.clock.fastForward(8100)
  assert.ok(await panel.getByRole("button", { name: "Play examples" }).isVisible())
  assert.match(await active.textContent(), /S\.Vitest/)
  await rotating.close()

  const plain = await browser.newPage({ javaScriptEnabled: false })
  await plain.goto(origin)
  await plain.emulateMedia({ reducedMotion: "reduce" })
  assert.equal(await plain.locator(".circuit").evaluate(el => el.getAnimations({ subtree: true }).length), 0)
  assert.equal(await plain.locator("button:visible").count(), 0)
  await plain.getByRole("radio", { name: "Build", exact: true }).check()
  assert.match(await plain.locator(".package-example pre:visible").textContent(), /S\.TsBuild/)
  await plain.getByRole("radio", { name: "profile.ts" }).check()
  assert.equal(await plain.locator(".plan:visible .run code").innerText(), "profile.test.ts")
  for (const id of ["affected", "early"]) {
    const image = plain.locator("#" + id + " .diagram")
    const href = await image.getAttribute("href")
    await image.click()
    assert.equal(plain.url(), origin + href)
    if (id === "affected") {
      assert.ok(await plain.locator("#prompt-pnpm").isVisible())
      assert.equal(await plain.locator("#prompt-t3code").innerText(), dryRun)
    } else assert.ok(await plain.locator(new URL(plain.url()).hash).isVisible())
    await plain.goto(origin)
  }
  await plain.locator("#classifier .diagram").click()
  assert.ok(plain.url().endsWith("/docs/predictive-ci"))
  await plain.goto(origin)
  await plain.locator("#benchmark summary").click()
  assert.equal(await plain.locator("#prompt-benchmark").isVisible(), true)
  await plain.locator("#results a").click()
  assert.ok(plain.url().endsWith("/docs/about/benchmarks#fail-fast"))
  await plain.getByRole("radio", { name: "Will it pass?" }).check()
  assert.equal(await plain.locator(".samples").isVisible(), true)
  await plain.locator(".samples").click()
  assert.ok(plain.url().endsWith("/docs/predictive-benchmark#early-confidence"))
  await plain.goto(origin + "/docs/about/benchmarks")
  await plain.locator(".instrument .reuse .timing-bars").click()
  assert.ok(plain.url().endsWith("/docs/about/benchmarks#warm-local-checks-on-whatsabi"))
  await plain.goto(origin + "/docs/about/benchmarks")
  await plain.getByRole("radio", { name: "Fail fast" }).check()
  await plain.locator(".failure a").click()
  assert.ok(plain.url().endsWith("/docs/about/benchmarks#fail-fast"))
  assert.equal(await plain.locator("#reuse-work a").first().getAttribute("href"), "#warm-local-checks-on-whatsabi")
  const charts = plain.locator(".worker-result:visible")
  const validate = async (workers, numbers, deltas) => {
    assert.equal(await plain.locator(".choice input:checked").inputValue(), String(workers))
    assert.deepEqual(await charts.locator(".timing-lane b").allTextContents(), numbers)
    assert.deepEqual(await charts.locator(".difference").allTextContents(), deltas)
    assert.ok(await charts.evaluate(node => [...node.querySelectorAll(".timing-lane")].every(row => {
      const [mins, secs] = row.querySelector("b").textContent.match(/\d+/g).map(Number)
      const pair = row.parentElement.querySelectorAll("b")
      const scale = Math.max(...[...pair].map(b => {
        const [m, s] = b.textContent.match(/\d+/g).map(Number)
        return 60 * m + s
      }))
      const observed = row.querySelector(".timing-bar").getBoundingClientRect().width
      const expected = row.querySelector(".timing-rail").getBoundingClientRect().width * (60 * mins + secs) / scale
      return Math.abs(observed - expected) < 1
    })))
  }
  await validate(4, ["3m 47s", "1m 49s", "24m 00s", "23m 32s"], ["1m 58s sooner", "28s sooner"])
  const repository = plain.getByRole("combobox", { name: "Repository" })
  const mean = plain.locator(".mean-result:visible")
  assert.deepEqual(await repository.locator("option").allTextContents(),
    ["All 18 repositories", ...report.repos.map(row => row.repo)])
  assert.equal(await mean.locator(".difference").innerText(), "21.6% sooner")
  for (const { repo, sampleCounts } of report.repos) {
    await repository.selectOption({ label: repo })
    assert.equal(await charts.count(), 0)
    const selected = plain.locator(".repository-result:visible")
    assert.ok((await selected.innerText()).includes(sampleCounts.evaluatedRuns + " changes"))
    if (!sampleCounts.attributedRegressionChanges) {
      assert.match(await selected.innerText(), /No new failures/)
      assert.equal(await mean.count(), 0)
    } else {
      assert.equal(await mean.locator(".timing-bar").count(), 2)
    }
  }
  await repository.selectOption({ label: "Effect-TS/effect" })
  assert.equal(await mean.locator(".slower .difference").innerText(), "286.2% later")
  await repository.selectOption({ label: "evmts/tevm" })
  assert.equal(await mean.locator(".difference").innerText(), "No change")
  await repository.selectOption({ label: "smithersai/smithers" })
  assert.match(await mean.innerText(), /1 sooner · 7 tied · 0 later/)
  await plain.getByRole("radio", { name: "16 workers" }).check()
  assert.match(await mean.innerText(), /0 sooner · 8 tied · 0 later/)
  await repository.selectOption("all")
  await plain.getByRole("radio", { name: "4 workers" }).check()
  await plain.getByRole("radio", { name: "4 workers" }).focus()
  await plain.keyboard.press("ArrowRight")
  await validate(16, ["2m 06s", "1m 31s", "23m 32s", "23m 32s"], ["35s sooner", "Under 1s later"])
  await plain.getByRole("radio", { name: "1 worker", exact: true }).click()
  await validate(1, ["13m 41s", "8m 24s", "123m 30s", "92m 40s"], ["5m 17s sooner", "30m 50s sooner"])
  await plain.getByText("Speedup and uncertainty", { exact: true }).click()
  assert.match(await plain.locator(".estimates:visible").innerText(), /1\.63×/)
  await plain.getByText("What if we skipped checks?", { exact: true }).click()
  const trade = plain.locator(".tradeoff")
  assert.match(await trade.innerText(), /Missed 1 of 90/)
  assert.match(await trade.innerText(), /17.75% less compute/)
  assert.equal(await trade.locator(".found").count(), 89)
  assert.equal(await trade.locator(".missed").count(), 1)
  for (const width of [320, 390, 701, 820, 1024]) {
    await plain.setViewportSize({ width, height: 800 })
    assert.equal(await plain.evaluate(() => document.documentElement.scrollWidth), width)
    assert.ok(await charts.evaluate(node => [...node.querySelectorAll(".timing-bars, .difference")].every(
      el => el.scrollWidth <= el.clientWidth
    )))
  }
})

test("a second build retires removed pages and the old price card but preserves unrelated files", async t => {
  const out = await mkdtemp(join(tmpdir(), "ci-rebuild-"))
  t.after(() => rm(out, { recursive: true, force: true }))
  const pages = await build()
  const old = "docs/strategies/retired.html"
  writeSite(out, new Map([...pages, [old, pages.get("docs.html")]]))
  const card = join(out, "blog/media/cloud-cap.png")
  const other = join(out, "blog/media/local.png")
  await writeFile(card, "retired price card")
  await writeFile(other, "unrelated image")
  await writeFile(join(out, "notes.html"), "local notes")
  assert.equal(await readFile(join(out, old), "utf8"), pages.get("docs.html"))
  writeSite(out, pages)
  await assert.rejects(readFile(join(out, old)), { code: "ENOENT" })
  await assert.rejects(readFile(card), { code: "ENOENT" })
  assert.equal(await readFile(other, "utf8"), "unrelated image")
  assert.equal(await readFile(join(out, "notes.html"), "utf8"), "local notes")
  assert.equal(await readFile(join(out, "docs.html"), "utf8"), pages.get("docs.html"))
})
