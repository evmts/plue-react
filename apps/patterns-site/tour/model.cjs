require("./rec.cjs")(async () => {
  const { host, base, server } = await require("./model-host.cjs")(p)
  try {
    p.on("console", (m) => {
      if (m.type() === "error") console.log("CONSOLE", m.text().slice(0, 240))
    })
    await p.goto(host.url)
    await p.waitForSelector(".node")
    groupStart("model")
    chapter(
      "device",
      "Run a model on this Mac",
      "On-device AI  /  Qwen 2.5  /  first load about 492 MB",
      "For real model output, start with one short task. Ask for the city in a sentence, then choose on device AI. Keep model caches the weights for future visits. Leave it off for this tab only. Here the model reads the sentence and returns its answer. Always check it against the input."
    )
    await a("new")
    await c(tile("agent"))
    await fill(field("name"), "Find the city")
    await fill(field("text"), "Return only the city name in the input.")
    await a("play")
    await fill("#run-input", "Our next event takes place in Lisbon on Friday.")
    await c("[data-run-mode=local]")
    await c(".cache:visible")
    await c(".cache:visible")
    await c("#start-run")
    await snap("#run-status", 0.95, "point", 420)
    await p.waitForSelector("#another-run", { timeout: 100000 })
    await done()
    assert((await p.innerText("#run-status")).includes("Completed"))
    chapter(
      "api",
      "Use an API endpoint",
      "API / Ollama  /  local OpenAI-compatible Qwen adapter",
      "The same step can use an Open A I compatible endpoint. Enter a base address, model name, and a key if required. This example calls a local adapter running the same model. Unlike on device mode, the prompt travels to the endpoint you choose. These settings stay in this tab."
    )
    await c("#another-run")
    await c("[data-run-mode=api]")
    await fill("#api-url", base + "/v1")
    await fill("#api-model", "qwen2.5-0.5b")
    await fill("#run-input", "We met in Oslo on Sunday.")
    await run()
    assert((await p.innerText("#run-status")).includes("Completed"))
    await esc()
    chapter(
      "host",
      "Use a connected host",
      "Local demo host  /  model callback and private workspace",
      "A host can add two more buttons. Here a local test host uses the same model to answer a connected agent step. Under Install, the host can also write the skill into a workspace. This demonstration uses private browser storage."
    )
    await p.evaluate(async () => {
      const { complete } = await import("/local-model.mjs")
      window.__smithersMcp = {
        runStep: (o) => complete({ ...o, limit: 40 }),
        async installSkill(payload) {
          const dir = await (
            await navigator.storage.getDirectory()
          ).getDirectoryHandle(payload.name, { create: true })
          for (const [k, v] of Object.entries({
            "SKILL.md": payload.markdown,
            "flow.ts": payload.typescript,
            "draft.json": JSON.stringify(payload.draft),
            "trigger.json": JSON.stringify(payload.trigger)
          })) {
            const handle = await dir.getFileHandle(k, { create: true }),
              w = await handle.createWritable()
            await w.write(v)
            await w.close()
          }
        }
      }
    })
    await a("play")
    await c("[data-run-mode=mcp]")
    await fill("#run-input", "The workshop is in Tokyo.")
    await run()
    assert((await p.innerText("#run-status")).includes("Completed"))
    await esc()
    await a("preview")
    await a("install")
    await a("mcp-install")
    await snap(".export-status", 1.4)
    await esc()
    chapter(
      "aiplan",
      "Generate with local AI",
      "Review the proposal before replacing your draft",
      "Use local AI in Generate to plan a less structured request. This uses the same small model. Check for missing conditions and human decisions. You can stop generation, revise the request, or close the proposal without changing your draft."
    )
    await c("#more")
    await a("generate")
    await fill("#description", "Summarize a release note and return a short title.")
    await c("#use-model")
    await c("#generate")
    await snap("#generate-status", 0.65, "point", 420)
    await c("#generate", 0.5)
    await wait(700)
    await snap("#generate-status")
    await c("#generate")
    await p.waitForFunction(() => !document.querySelector("#description").disabled, null, { timeout: 110000 })
    console.log((await p.innerText("#composer")).slice(-480))
    await snap("#generate-status", 1.5)
    if (await p.isVisible("#use-draft")) await snap("#proposal .outline", 1.1)
    chapter(
      "agent-plan",
      "Request a saved agent plan",
      "Smithers Agents  /  sign-in and plan selection happen outside Flows",
      "Choose a saved Smithers agent opens a separate window. Only the description is handed off. Review the request there before running it. A returned plan comes back here for review. We stop at the handoff, without using a signed in agent."
    )
    await fill("#description", "Plan a weekly release brief.")
    await c("#use-cloud-agent")
    await snap("#generate-status", 1.4)
    await esc()
    await snap(node(1))
  } finally {
    server.close()
    host.close()
  }
})
