require("./rec.cjs")(async () => {
  let group = process.argv[2]
  groupStart(group)
  await go()
  if (group === "files") {
    chapter(
      "backup",
      "Save and reopen drafts",
      "One local draft  /  editable JSON for every version you keep",
      "The editor remembers one local draft. Save a copy before trying another template. Here we download a research brief, open a blank flow and load that file again. A reload confirms that the restored draft is now the local one."
    )
    await a("templates")
    await a("template-research")
    await a("templates")
    await dl(act("save"), "research.json")
    await a("template-blank")
    await a("templates")
    let fc = p.waitForEvent("filechooser")
    await a("load")
    await (await fc).setFiles("../examples/research.json")
    await snap(node(1))
    await p.reload()
    await snap("#name")
    chapter(
      "import",
      "Import a skill",
      "Paste Markdown or drop a Markdown or JSON file on the canvas",
      "Paste an existing skill into Templates. Flows uses headings and lists to infer editable steps. Inspect the result and keep companion files separately. You can also drop a file on the canvas. Here the release brief comes back with its named input."
    )
    await a("templates")
    await a("import-skill")
    await fill(
      "#skill-import-text",
      "---\nname: verify-release\ndescription: Check the release evidence.\n---\n# Verify release\n\n## Check evidence\n- Compare test results with the release note.\n\n## Draft summary\n- List the remaining risks."
    )
    await a("apply-import-skill")
    await snap(node(1), 1.2)
    await c(node(1))
    await snap(field("text"))
    let transfer = await p.evaluateHandle(
      (raw) => {
        let dt = new DataTransfer()
        dt.items.add(new File([raw], "release-brief.json", { type: "application/json" }))
        return dt
      },
      fs.readFileSync("../examples/release-brief.json", "utf8")
    )
    await p.dispatchEvent("#canvas", "dragover", { dataTransfer: transfer })
    await snap([753, 417])
    await p.dispatchEvent("#canvas", "drop", { dataTransfer: transfer })
    await c(node(0))
    await snap("[data-input-field=label]", 1.1)
    chapter(
      "share",
      "Share a snapshot",
      "Anyone with the link can read the draft",
      "Share copies the entire draft into the link. Leave credentials out. To see how opening works, switch to another template, then follow our copied link. The shared draft opens temporarily. Undo takes us back. Editing the shared copy makes it the local draft."
    )
    await a("share")
    await snap("#notice")
    const link = await p.evaluate(() => navigator.clipboard.readText())
    assert(link.includes("#flow="))
    await a("templates")
    await a("template-digest")
    await snap(node(0))
    await p.goto(link)
    await snap("#notice", 1.4)
    await a("undo")
    await snap(node(0))
    await a("redo")
    await fill("#name", "Release brief v2")
    await snap("#saved")
    chapter(
      "recover",
      "Recover a Patterns draft",
      "Legacy browser profile  /  sample data on the recovery page",
      "Old drafts live under the old site address. In the browser profile you used for Patterns, follow the recovery link. This example uses a sample draft. Download the file, then use Open draft in Flows. Session credentials stay behind."
    )
    await snap("a.recover", 1.1)
    await p.route("https://patterns.smithers.sh/recover.html", (r) =>
      r.fulfill({ path: require("node:path").resolve(__dirname, "../site/recover.html") })
    )
    await p.goto("https://patterns.smithers.sh/recover.html")
    await p.evaluate(
      (v) => localStorage.setItem("smithers.patterns.draft.v1", v),
      fs.readFileSync("../examples/research.json", "utf8")
    )
    await p.reload()
    await dl("button", "recovered.json")
    await snap("main")
    await go()
    await a("templates")
    await snap(act("load"))
    await p.setInputFiles("#import", "../examples/recovered.json")
    await snap(node(1))
  }
  if (group === "export") {
    chapter(
      "markdown",
      "Preview and export the skill",
      "SKILL.md  /  the prompt your agent will read",
      "Open Preview to check the packages and host services the skill needs. Read through the steps, then choose Export. Copy the project prompt to your agent. It asks the agent to reuse existing workflows, add missing dependencies, and supply services such as a virtual file system. Download the instructions from the Markdown tab. Permissions stay separate."
    )
    await a("preview")
    await snap("#popup pre")
    await loc("#popup pre").evaluate((el) => (el.scrollTop = el.scrollHeight))
    await snap("#popup pre")
    await a("copy")
    await snap(act("copy"))
    await esc()
    await a("export")
    await loc("#export-panel > summary").click()
    await snap("#popup pre")
    await a("copy")
    await snap(act("copy"))
    await loc(".skill-install [data-action=preview]").click()
    await dl(act("download"), "SKILL.md")
    await snap(".export-status")
    chapter(
      "install",
      "Choose an install target",
      "Check the destination before running a copied command",
      "Install prepares a command for Claude Code, Codex, Antigravity or Smithers. Notice how the destination changes. Copy command leaves execution to you. Check the path carefully because it can replace a skill that already exists."
    )
    await a("install")
    await snap("#export-panel p")
    for (let k of ["codex", "antigravity", "smithers"]) {
      await a("install-target-" + k)
      await snap("#export-panel p")
    }
    await a("copy")
    await snap(act("copy"))
    chapter(
      "bundle",
      "Download code and triggers",
      "TypeScript, trigger manifest and ZIP bundle",
      "Smithers T S gives you a typed plan. For an ordinary draft you still supply the actions and test the code. The Trigger tab describes the event to register on a host. Download the bundle for the skill, code and non manual trigger together."
    )
    await a("typescript")
    await snap("#popup pre")
    await dl(act("download"), "flow.ts")
    await a("trigger")
    await snap("#popup pre")
    await dl(act("download"), "trigger.json")
    await c("#tab-preview")
    await dl(act("download-zip"), "review.zip")
    await snap(".export-status", 1.3)
    await esc()
    chapter(
      "identity",
      "Recognize an installed program",
      "Changing instructions switches Play back to a draft",
      "Compare that export with Simple Workflow. Its TypeScript includes the action and a run function. Rename the display title and it still runs in this browser. Change an instruction and Play switches back to draft mode. Undo brings back the installed program."
    )
    await go("simple-workflow")
    await a("preview")
    await a("typescript")
    await loc("#popup pre").evaluate((el) => (el.scrollTop = el.scrollHeight))
    await snap("#popup pre")
    await dl(act("download"), "greeting.ts")
    await esc()
    await fill("#name", "Welcome")
    await a("play")
    await snap("[data-run-mode=browser]")
    await esc()
    await c(node(1))
    await fill(field("text"), "Welcome the visitor by name.")
    await a("play")
    await snap("[data-run-mode=dry]")
    await esc()
    await a("undo")
    await snap(node(1))
    chapter(
      "cloud",
      "Choose the execution host",
      "Cloud setup only  /  a running workspace and delegated token are required",
      "For an installed program, compare Dry run, This browser, and Smithers Cloud. Cloud needs a running workspace and a delegated token. Inputs go to that workspace and normal billing applies. We’ll stay in this browser for the examples that follow."
    )
    await a("play")
    await c("[data-run-mode=dry]")
    await c("[data-run-mode=cloud]")
    await snap("#cloud-workspace")
    await snap("#cloud-token")
    await c("[data-run-mode=browser]")
    await snap("#run-input")
  }
  if (group === "mcp") {
    chapter(
      "headless",
      "Connect a coding agent",
      "Headless MCP  /  catalog and authoring without tab access",
      "Connect M C P prepares setup instructions for a coding agent. On a static host with no live bridge, View prompt shows the headless setup. That gives a client access to the catalog and authoring tools without control of this canvas."
    )
    await a("connect")
    await c("#popup summary")
    await a("mcp-client-codex")
    await c("#popup summary")
    await snap("#popup pre")
    await a("mcp-client-http")
    await c("#popup summary")
    await snap("#popup pre")
    const { startStudioWithMcp, callTool } = await import("./studio-host.mjs"),
      host = await startStudioWithMcp("runtime.mjs")
    try {
      await p.route("http://127.0.0.1:**/*", (r) => r.continue())
      await p.goto(host.url)
      await p.waitForSelector(".node")
      chapter(
        "session",
        "Pair a live session",
        "Claude Code, Antigravity, Codex, Cursor and HTTP",
        "Here the actual session bridge runs locally. Choose a client and find the copy button. In a live session that prompt contains a private token. Only share it with a trusted client. When the agent first reads the canvas, Patterns opens. The agent can now recommend a recurring task."
      )
      await a("pair-claude")
      await p.waitForSelector(".mcp-status.live")
      for (let k of ["agy", "codex", "cursor", "http", "claude"]) await a("mcp-client-" + k)
      await snap(".mcp-status")
      let token = await p.evaluate(
        () => JSON.parse(sessionStorage.getItem("smithers.patterns.mcp.v1")).mcpToken
      )
      const tool = async (k, arg = {}) => {
        const r = await callTool(host.url, k, arg, { token })
        assert(!r.isError, k)
        await wait(240)
      }
      await tool("get_studio_state")
      await snap("#guide #search", 2)
      await esc()
      await snap(act("connect"), 1.5)
      chapter(
        "remote",
        "Watch an MCP client edit",
        "Local live bridge  /  changes appear directly on the canvas",
        "Our client creates a Friday digest, gives it a name and connects the trigger to the last step. It opens the filtered library and starts a run. I approve it in the browser. These changes are visible in the editor. Undo works here too."
      )
      await snap(node(0))
      await tool("create_workflow", {
        description:
          "Every Friday at 09:00 UTC, review open issues and summarize commits in parallel, then ask for approval, then return a team digest."
      })
      await snap(node(1), 1.2)
      await tool("rename_workflow", { name: "Friday Engineering Digest" })
      await snap("#name")
      await tool("connect_output", { sourceNodeIndex: 0, targetNodeIndex: 5 })
      await snap(field("text"))
      await tool("ui_control", {
        action: "open_dialog",
        dialog: "guide",
        category: "composite",
        search: "Check suite"
      })
      await snap(".card:visible h3")
      await tool("ui_control", { action: "close_dialog" })
      await tool("ui_control", { action: "run_workflow", input: "Release notes for Atlas" })
      await snap(".question")
      await c(btn("Approve"))
      await done()
      await esc()
      await a("undo")
      await snap(node(1))
      chapter(
        "handoff",
        "Take control of the canvas",
        "The highlighted step is a pointer, not an execution",
        "The agent can point to a block while you keep your own selection. Its label describes what it is showing. Choose Take over to pause agent commands, then Resume agent when you are ready to hand back control."
      )
      await tool("ui_control", { action: "point_at", nodeIndex: 1, message: "Review this step" })
      await snap(".agent-target", 1.6)
      await c(btn("Take over"))
      await snap("#agent-activity", 1.5)
      const held = await callTool(host.url, "rename_workflow", { name: "Blocked while paused" }, { token })
      assert(held.isError)
      await c(btn("Resume agent"))
      await snap("#agent-activity", 1.3)
      chapter(
        "revoke",
        "Control session access",
        "Rotate the token or disconnect the session",
        "New token invalidates the previous prompt. Disconnect revokes this session altogether. You can start another session when you need it. Nobody needs to see the token in a screen recording."
      )
      await a("connect")
      await a("mcp-rotate")
      await snap(".mcp-status")
      await a("mcp-disconnect")
      await snap(act("mcp-reconnect"))
      await esc()
      await snap(act("connect"))
    } finally {
      host.close()
    }
  }
  if (group === "mobile") {
    chapter(
      "mobile",
      "Edit on a small screen",
      "Dark appearance  /  block drawer, tap targets and zoom",
      "On a narrow screen, the block library becomes a drawer. Tap a block to open settings. Add an approval from the picker and close the inspector. You can still zoom to fit, search Patterns and preview the skill. The theme follows the device."
    )
    await p.setViewportSize({ width: 390, height: 738 })
    await p.emulateMedia({ colorScheme: "dark" })
    await p.reload()
    await snap(node(1))
    await a("library")
    await snap(tile("agent"))
    await a("close-library")
    await c(node(1))
    await a("after")
    await c(pick("approve"))
    await a("deselect")
    await a("in")
    await a("fit")
    await a("guide")
    await fill("#search", "Friday update bot")
    await c(".card:visible [data-pattern=open]")
    await a("preview")
    await snap("#popup pre")
  }
  if (group === "end") {
    chapter(
      "recap",
      "Take a flow into your project",
      "Save the draft, test both paths and register triggers on the host",
      "Back at the review, the useful question is what you can trust. The canvas shows the procedure. Play gives you evidence for one input. The skill carries the instructions into your project. Save your draft, test both outcomes, and make sure the host enforces every permission and approval before connecting a real event."
    )
    await a("play")
    await run()
    await esc()
    await a("preview")
    await a("trigger")
    await snap("#popup pre")
    await esc()
    await snap(node(2), 1.6)
    await snap(null, 1.2)
  }
})
