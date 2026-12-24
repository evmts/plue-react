const { start, url } = require("./base.cjs"),
  fs = require("fs"),
  assert = require("assert")
module.exports = async (fn) => {
  const { b, p } = await start()
  let group,
    scene,
    s = 0,
    lg = []
  const wait = (ms) => p.waitForTimeout(ms),
    loc = (x) => (typeof x === "string" ? p.locator(x).first() : x)
  const act = (k) => '[data-action="' + k + '"]:visible',
    node = (i) => '[data-node="' + i + '"]',
    field = (k) => '[data-field="' + k + '"]',
    tile = (k) => "#palette [data-kind=" + k + "]",
    pick = (k) => "#popup [data-kind=" + k + "]",
    btn = (name) => p.getByRole("button", { name, exact: true }).first()
  const groupStart = (g) => {
    group = g
    s = 0
    lg = []
  }
  const chapter = (key, title, tip, speech) => {
    scene = { key, title, tip, speech, shots: [] }
    lg.push(scene)
    console.log(group, key, title)
  }
  const snap = async (x = null, w = 1, kind = "point", ms = 120) => {
    if (ms) await wait(ms)
    let pos = null
    if (x) {
      if (Array.isArray(x)) pos = x
      else {
        let l = loc(x)
        await l.waitFor({ state: "visible" })
        await l.scrollIntoViewIfNeeded()
        await wait(55)
        let box = await l.boundingBox()
        pos = [box.x + box.width * 0.5, box.y + box.height * 0.5]
      }
    }
    const file = "frames/" + group + "-" + ++s + ".png"
    await p.screenshot({
      mask: scene.key === "headless" ? [] : [p.locator(".mcp-instruction ~ details pre:visible")],
      path: file,
      animations: "disabled",
      caret: "hide"
    })
    scene.shots.push({ file, pos, w, kind })
    fs.writeFileSync("logs/" + group + ".json", JSON.stringify(lg))
  }
  const c = async (x, w = 0.67) => {
    await snap(x, w, "click")
    await loc(x).click()
  }
  const fill = async (x, v, w = 0.55) => {
    await snap(x, w, "edit")
    await loc(x).fill(v)
  }
  const sel = async (x, v) => {
    await snap(x, 0.65, "click")
    await loc(x).selectOption(v)
  }
  const a = async (k, w) => {
    if (["new", "guide", "generate", "create-flow"].includes(k)) await c("#new-flow")
    if (["preview", "project-evals", "run-history"].includes(k)) await c("#play-options")
    await c(act(k), w)
  },
    esc = async () => {
      await p.keyboard.press("Escape")
      await wait(100)
    }
  const openStarter = async key => {
    await a("guide")
    await c(`[data-starter="${key}"] [data-pattern=open]`)
  }
  const openDrafts = async () => {
    await a("guide")
    await c("[data-action=my-flows]")
  }
  const go = async (id = "") => {
    await p.goto(url + (id ? "?pattern=" + id : ""))
    await p.waitForSelector(".node")
    await p.evaluate(() => document.fonts.ready)
    await wait(180)
  }
  const drag = async (x, y) => {
    await snap(x, 0.65, "click")
    let q = await loc(x).boundingBox(),
      t = await loc(y).boundingBox()
    let X = q.x + q.width / 2,
      Y = q.y + q.height / 2
    await p.mouse.move(X, Y)
    await p.mouse.down()
    for (let z of [0.3, 0.65, 1]) {
      let dest = [X + (t.x + t.width / 2 - X) * z, Y + (t.y + t.height / 2 - Y) * z]
      await p.mouse.move(...dest, { steps: 6 })
      await snap(dest, 0.23, "drag", 15)
    }
    await p.mouse.up()
    await wait(200)
  }
  const dl = async (x, file) => {
    let q = p.waitForEvent("download")
    await c(x)
    let d = await q
    await d.saveAs("../examples/" + file)
    assert(fs.statSync("../examples/" + file).size > 0)
  }
  const done = async (w = 1.8) => {
    // The API and connected host chapters also run local inference while
    // the catalog capture is busy. Give them the on-device chapter's budget.
    await p.waitForSelector("#another-run", { timeout: group === "model" ? 100000 : 9000 })
    await wait(120)
    let text = await p.innerText("#playback")
    console.log(text.replaceAll("\n", " ").slice(0, 230))
    await snap("#run-status", w)
    if (!text.includes("Completed")) console.log("Run outcome", scene.key, text.slice(0, 90))
  }
  const run = async () => {
    await c("#start-run")
    await done()
  }
  Object.assign(global, {
    fs,
    assert,
    p,
    b,
    url,
    wait,
    loc,
    act,
    node,
    field,
    tile,
    pick,
    btn,
    groupStart,
    chapter,
    snap,
    c,
    fill,
    sel,
    a,
    esc,
    go,
    openStarter,
    openDrafts,
    drag,
    dl,
    done,
    run
  })
  try {
    await fn()
  } catch (e) {
    console.error("FAIL", group, scene?.key, e.message?.slice(0, 900), e.stack?.split("\n").slice(-5))
    process.exitCode = 1
  } finally {
    await b.close()
  }
}
