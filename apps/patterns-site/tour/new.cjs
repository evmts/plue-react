require("./rec.cjs")(async () => {
  const g = process.argv[2]
  groupStart(g)
  await go()
  p.setDefaultTimeout(5000)
  if (g === "children") {
    chapter(
      "extract",
      "Extract a reusable subflow",
      "Name the review and edit its instructions",
      "Imagine we want to run the same review twice. Select the reviewer and turn it into a subflow. Name it Regression check, then open it to narrow the instructions. Ask the reviewer to look for changes to prices and quantities."
    )
    await c(node(1))
    await a("convert-child")
    await fill(".child-editor input", "Regression check")
    await c("[data-confirm]")
    await a("open-child")
    await fill("[data-instruction]", "Look for regressions in prices and quantities.")
    await snap("[data-instruction]", 1.4)
    await c("[data-confirm]")
    chapter(
      "reuse",
      "Reuse the saved review",
      "Reload the draft and insert a second copy",
      "Reload the draft and check the saved instructions. Now add a step after the review. Choose the existing subflow and confirm. The canvas shows two calls to our review. When you export the skill, its instructions appear in line."
    )
    await p.reload()
    await c(node(1))
    await a("open-child")
    await snap("[data-instruction]")
    await a("close")
    await c(node(1))
    await a("after")
    await a("reuse-child")
    await c("[data-confirm]")
    await snap(node(2))
    await a("preview")
    await snap("#popup pre", 1.7)
  }
  if (g === "actions") {
    await go("sequence")
    chapter(
      "connector",
      "Choose a connector action",
      "48 actions · Incoming events are listed separately",
      "Open a tool step and choose a connector action. The picker offers forty eight actions. Here we choose Slack replies. Look for the channel identifier and message timestamp. The original instructions remain editable. An unbound tool still needs a provider. You can enter a custom tool name or check the separate list of incoming events."
    )
    await c(node(1))
    const picker = p.getByLabel("Connector action", { exact: true })
    await snap(picker)
    assert.equal(await picker.locator("optgroup option").count(), 48)
    await sel(picker, "connectors.slack.listReplies")
    await snap("#connector-fields", 2)
    await snap(field("text"))
    await snap("#tool-binding")
    await fill(p.getByLabel("Tool name"), "custom.tool")
    await c(p.getByText("Incoming events (2)", { exact: true }))
    await snap("#inspector", 1.6)
  }
  if (g === "sourceedit") {
    chapter(
      "editplan",
      "Edit instructions in TypeScript",
      "More · Download the plan or edit supported text",
      "The More menu includes a direct TypeScript download. To change the plan here, open Code and choose Edit. We'll update the review instructions to check the subtotal. Apply the change, return to the canvas and open the reviewer. The new text appears in the inspector."
    )
    await c("#more")
    await dl("#advanced [data-source=download]", "review-plan.ts")
    await c("#more")
    await a("code")
    await c("[data-source=edit]")
    const raw = loc("#source textarea")
    const old = await raw.inputValue()
    assert(old.includes("Review the pull request diff"))
    await raw.fill(
      old.replace(
        JSON.stringify(
          "Review the pull request diff for bugs, missing tests, and breaking changes. Cite the file and line for each finding."
        ),
        JSON.stringify("Check the subtotal. Review the pull request diff for bugs.")
      )
    )
    await raw.evaluate((el) => {
      el.setSelectionRange(el.value.indexOf("Check the subtotal"), el.value.indexOf("Check the subtotal") + 19)
      el.blur()
      el.focus()
    })
    await snap(raw, 1.5)
    await c("[data-source=apply]")
    await raw.waitFor({ state: "hidden" })
    await a("canvas")
    await c(node(1))
    await snap(field("text"), 2)
    chapter(
      "agentchoice",
      "Copy an agent-specific prompt",
      "Review the prompt before handing it to your agent",
      "Choose Export and select the agent that will receive the instructions. Here we switch from Codex to Cursor. Expand the prompt to check the destination and see what the agent should reuse. Copy sends it to your clipboard. Installation still requires a separate action in your project."
    )
    await a("export")
    await sel(".skill-install select", "codex")
    await snap(".skill-install select")
    await sel(".skill-install select", "cursor")
    await c("#export-panel > summary")
    await snap("#popup pre", 2)
    await a("copy")
    await snap(".export-status", 1.6)
  }
})
