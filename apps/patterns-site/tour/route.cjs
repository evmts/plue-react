require("./rec.cjs")(async () => {
  const { host, base, server } = await require("./model-host.cjs")(p)
  try {
    p.on("console", (m) => {
      if (m.type() === "error") console.log("CONSOLE", m.text().slice(0, 240))
    })
    await p.goto(host.url)
    await p.waitForSelector(".node")
    groupStart("routing")
    const { block, templates } = await import("../site/flow.mjs")
    let flow = {
      ...templates.blank(),
      name: "Route a request",
      steps: [
        block("branch", "Mentions apricot?", {
          text: "Does the input contain the word apricot?",
          lists: [[block("approve", "Review fruit order")], [block("approve", "Review other order")]]
        })
      ]
    }
    fs.writeFileSync("../examples/route.json", JSON.stringify(flow, null, 2))
    await p.setInputFiles("#import", "../examples/route.json")
    chapter(
      "manual-path",
      "Decide who chooses the path",
      "Manual routing overrides model decisions for branches and loops",
      "This question can go to a model, or you can take control. First let the model choose. Inspect its decision, then approve the next step. Run again and check Choose paths myself. Even with the same input, we can now test the opposite branch and decline it."
    )
    await a("play")
    await fill("#run-input", "One apricot, please.")
    await c("[data-run-mode=local]")
    if (await p.isChecked("#manual-paths")) await c("#manual-paths")
    await c("#start-run")
    await snap("#run-status", 0.65, "point", 480)
    await p.waitForSelector(".question", { timeout: 110000 })
    let yes = (await p.innerText("#trace")).includes("Taking Yes")
    assert(
      !yes && (await p.innerText("#trace")).includes("Taking No"),
      "The model chose a different path. Update narration and captions before publishing."
    )
    await snap(".question")
    await c(btn("Approve"))
    await done()
    await c("#another-run")
    await c("#manual-paths")
    await c("#start-run")
    await c(btn(yes ? "No" : "Yes"))
    await c(btn("Decline"))
    await done()
  } finally {
    server.close()
    host.close()
  }
})
