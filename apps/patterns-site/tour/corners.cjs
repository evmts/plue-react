require("./rec.cjs")(async () => {
  const { block, templates } = await import("../site/flow.mjs")
  const draft = async (name, steps) => {
    let f = { ...templates.blank(), name, steps }
    let file = name.toLowerCase().replaceAll(" ", "-") + ".json"
    fs.writeFileSync("../examples/" + file, JSON.stringify(f, null, 2))
    await p.setInputFiles("#import", "../examples/" + file)
    await p.waitForFunction((n) => document.querySelector("#name").value === n, name)
  }
  await go()
  groupStart("morelib")
  chapter(
    "copylink",
    "Keep the current trigger",
    "Insert after selection  /  manual copy when clipboard access is off",
    "There’s another way to insert. Select the reviewer and search the library. A search with no matches leaves the filters in place. If clipboard access is blocked, Copy link selects the address for you. Close it and choose Insert steps. The original trigger stays put."
  )
  await p.context().clearPermissions()
  await p.context().grantPermissions([])
  await c(node(1))
  await a("guide")
  await fill("#search", "Missing example 000")
  await fill("#search", "Check suite", 1.15)
  await snap(".card:visible .source")
  await c(".card:visible [data-pattern=link]")
  await snap("#popup textarea")
  await esc()
  await c(".card:visible [data-pattern=insert]")
  await snap(node(0), 1.5)
  await p.keyboard.press("Control+z")
  await snap(node(1))
  groupStart("morelogic")
  chapter(
    "parallel-tools",
    "Answer two waiting tools",
    "Independent tool requests can finish in either order",
    "What happens if two parallel paths both need input? These two tools are waiting at the same time. Answer the second one first. Only that path completes. Supply the first result, and the join can now see both values."
  )
  await draft("Compare evidence", [
    block("parallel", "Compare evidence", {
      lists: [
        [block("tool", "Read changes", { text: "Paste the release changes." })],
        [block("tool", "Read tests", { text: "Paste the test result." })]
      ]
    })
  ])
  await snap(node(1))
  await a("play")
  await fill("#run-input", "Release 42")
  await c("#start-run")
  await fill(p.locator(".question textarea").nth(1), "12 passing tests.")
  await c(p.locator(".question button").nth(1))
  await snap(node(3))
  await fill(".question textarea", "Fixed cart totals.")
  await c(".question button")
  await done()
  await esc()
  chapter(
    "guard",
    "Check nested repeat limits",
    "Runs expanding beyond 512 actions are rejected up front",
    "Two loops can multiply the work surprisingly fast. Both of these repeat blocks allow twenty passes. Start the rehearsal and Flows checks how many actions that could require. It rejects the plan before the tool can even ask for input."
  )
  let repeat = (name, step) => block("repeat", name, { limit: "20", lists: [[step]] })
  await draft("Nested checks", [
    repeat("Check batches", repeat("Check records", block("tool", "Read one record")))
  ])
  await c(node(1))
  await c(node(2))
  await snap(field("limit"))
  await a("play")
  await fill("#run-input", "Inspect the release list.")
  await c("#start-run")
  await snap("#run-status", 1.7)
  assert((await p.innerText("#run-status")).includes("512"))
  await esc()
  groupStart("resume")
  chapter(
    "discard",
    "Resume or discard pending work",
    "Stopping a durable example can leave a pending request",
    "A stopped human task is still available after a reload. Resume brings the form back. If the request is obsolete, stop and discard it instead. The same distinction applies to a waiting signal and a pending timer."
  )
  await go("human-task")
  await a("play")
  await c("#start-run")
  await snap(".triage")
  await c("#stop-run")
  await p.reload()
  await a("play")
  await c(btn("Resume task"))
  await snap(".triage")
  await c("#stop-run")
  await c("#another-run")
  await c(btn("Discard task"))
  await snap("#run-status")
  await go("wait-for-signal")
  await a("play")
  await c("#start-run")
  await wait(300)
  await c("#stop-run")
  await c("#another-run")
  await c(btn("Discard wait"))
  await snap("#run-status")
  chapter(
    "timer-guard",
    "Test the Cloud time limit",
    "Local validation only  /  offline with dummy values",
    "A Cloud timer must fit inside a short command. Here we’re offline with dummy credentials. Ask for a minute and the editor refuses it locally. You can start a longer timer here in the browser, then resume in Cloud during the final fifteen seconds."
  )
  await go("durable-timer")
  await a("play")
  await p.waitForSelector('#run-setup[data-runtime="ready"]')
  await p.context().setOffline(true)
  await c("[data-run-mode=cloud]")
  await fill("#run-input", '{"seconds":60,"message":"Check status"}')
  await c("#start-run")
  await fill("#cloud-workspace", "cloud-example")
  await fill("#cloud-token", "unused-demo-value")
  await c("#start-run")
  await snap("#run-status", 1.5)
  assert((await p.innerText("#run-status")).includes("time-limited"))
  await c("#another-run")
  await c("[data-run-mode=browser]")
  await c("#start-run")
  await wait(300)
  await c("#stop-run")
  await c("#another-run")
  await c(btn("Discard timer"))
  await snap("#run-status")
})
