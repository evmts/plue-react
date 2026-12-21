require("./rec.cjs")(async () => {
  const group = process.argv[2]
  groupStart(group)
  p.setDefaultTimeout(4000)
  await go()
  if (group === "connect") {
    chapter(
      "testevent",
      "Test a pull request trigger",
      "Local event · No webhook registered",
      "Before we connect a repository, let's test the trigger. This example watches pull requests against main. Check the event, then change its target to staging and try again. Only the first event matches. The original trigger still watches main. Enabling it requires a connected host."
    )
    await c(node(0))
    await a("test-trigger")
    let e = loc("[data-check]").locator("..")
    const event = p.getByRole("dialog", { name: "Test trigger" }).locator("textarea")
    await c("[data-check]")
    await snap("[data-enable]", 1.4)
    await fill(event, (await event.inputValue()).replaceAll("main", "staging"))
    await c("[data-check]")
    await snap("[data-enable]", 1.5)
    await esc()
    await snap(field("text"))
    chapter(
      "livecheck",
      "Check Live readiness",
      "Disconnected host · Dry runs remain available",
      "Play gives us a second check. Choose Live and look at the disabled start button. Open setup to see what's missing. You can still switch to a dry run and rehearse the steps without connecting an account."
    )
    await a("play")
    await c("[data-run-mode=providers]")
    await snap("#start-run")
    await c("#live-setup")
    await snap(".provider-setup")
    await c(btn("Close setup"))
    await c("[data-run-mode=dry]")
    await snap("#start-run")
    await esc()
    chapter(
      "hosts",
      "Choose a repository and a default agent",
      "Demo host · Synthetic account and repository",
      "For this demonstration, a local test host supplies a sample account, two agents and one repository. Select the reviewer and open Assign agent. Confirm the account, choose the app installation, then select the repository. Set a default agent, model and effort for the flow."
    )
    await p.evaluate(() => {
      const base = { account: "sandbox", revision: 1, available: true }
      const agent = (id) => ({
        ...base,
        id,
        kind: "local",
        paired: true,
        models: [{ id: "demo-model", efforts: ["low", "high"] }],
        run({ step }) {
          return step.kind === "branch" ? "0" : "Demo host reviewed the sample."
        }
      })
      window.__smithersProviders = {
        registry: {
          account: base.account,
          agents: [agent("writer"), agent("reviewer")],
          github: {
            installations: [
              {
                ...base,
                id: "example-app",
                repositories: [{ id: "42", fullName: "sandbox/storefront", available: true }]
              }
            ]
          }
        }
      }
    })
    await c(node(1))
    await a("assign")
    const key = (k) => '[data-setting="' + k + '"]'
    await snap(".provider-setup")
    await c(key("account"))
    for (const k of ["app", "repo", "default", "default-model", "default-effort"]) await sel(key(k), "0")
    await snap(key("default-effort"))
    chapter(
      "override",
      "Assign one step to a specialist",
      "Demo host · Step overrides and connection checks",
      "Give the review step its own agent and choose high effort. The other steps inherit the default. Check the assignment on the canvas, then open Live. Watch what happens if the reviewer disconnects before the run starts. Flows checks again and blocks the run."
    )
    await sel(key("1"), "1")
    await sel(key("1-model"), "0")
    await sel(key("1-effort"), "1")
    await snap(key("1-effort"))
    await c(btn("Close setup"))
    await snap(".assigned", 1.5)
    await a("play")
    await c("[data-run-mode=providers]")
    await fill("#run-input", "Review the subtotal change.")
    await snap("#live-summary", 1.4)
    await p.evaluate(() => {
      window.__smithersProviders.registry.agents[1].paired = false
      document.querySelector("#start-run").click()
    })
    assert(await p.isDisabled("#start-run"))
    await snap("#live-summary", 2)
  }
  if (group === "observe") {
    chapter(
      "subscribe",
      "Follow a step in Inbox",
      "Subscriptions stay in this tab",
      "To follow just the reviewer, select the step and subscribe. Run the sample. Seven times three should be twenty one, but the changed code returns ten. Open Inbox to find the output from the step you followed. The subscription stays in this tab."
    )
    await c(node(1))
    await c("[data-subscription]")
    await a("play")
    await run()
    await c("#run-inbox")
    await c("#inbox summary")
    await snap("#inbox details", 1.8)
    await go("human-approval")
    chapter(
      "inbox",
      "Decide from Inbox",
      "Human approval · Deny and check the result",
      "Inbox also holds decisions. Start the human approval example with a proposed note. The run pauses. Open Inbox to review the proposal, write a reason and deny the change. The run finishes with the saved note untouched. Reopen Inbox to check the decision."
    )
    await a("play")
    await fill("#run-input", "Publish the draft release notes.")
    await c("#start-run")
    await snap(".review-note")
    await c("#run-inbox")
    await fill("#inbox .review-note textarea", "Wait for the final tests.")
    await c(btn("Deny"))
    await done()
    await c("#run-inbox")
    await snap("#inbox details", 1.5)
  }
  if (group === "compare") {
    const h = p.locator("#run-history")
    chapter(
      "records",
      "Keep two sample results",
      "Run history · Results are optional",
      "To compare two runs, opt in to keeping their results. Start with the broken change. Run again with the corrected version, and notice the checkbox has reset. Choose to keep this result too. Now open run history and select the review step."
    )
    await a("play")
    for (const choice of ["0", "1"]) {
      if (choice === "1") await c("#another-run")
      await c("#keep-results")
      await sel("#sample-case", choice)
      await run()
    }
    await c("#playback [data-records]:visible")
    await c(h.getByRole("button", { name: "Review changes", exact: true }))
    chapter(
      "evaluate",
      "Turn a comparison into an eval",
      "Check one step or the whole workflow",
      "Compare the two reviews. One reports ten, the other twenty one. Save the corrected output as an evaluation. We expect a result of twenty one. Here it passes. The other run used different trigger input. To see a failure, save a workflow check with an expectation that neither run satisfies."
    )
    await h.getByLabel("Compare with").selectOption({ index: 1 })
    await snap(h.getByLabel("Compare with"), 2)
    await c(h.getByText("Save as eval").first())
    await fill(h.getByLabel("Expected text"), "expected 21, got 21")
    await c(btn("Save eval"))
    await snap(h.getByText("Pass", { exact: true }).first(), 2)
    await c("[data-runs]")
    await c(h.getByText("Save as eval"))
    await fill(h.getByLabel("Expected text"), "No changes detected")
    await c(btn("Save eval"))
    await snap(h.getByText("Fail", { exact: true }).first(), 1.5)
  }
})
