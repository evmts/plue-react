require("./rec.cjs")(async () => {
  const sections = {
    intro: async () => {
      chapter(
        "read",
        "Read a flow",
        "Follow a pull request from trigger to draft feedback",
        "Start with a very concrete question. Can this review catch a broken subtotal without posting anything to GitHub? In Smithers Flows, read from the orange trigger down through the purple reviewer. The blue question chooses which green answer to draft."
      )
      await snap(act("pair-claude"), 3)
      await c(btn("Explore this sample"))
      await snap(node(0), 1.1)
      await c(node(1))
      await snap(field("text"))
      await c(node(2))
      await snap(".route")
      await c(node(3))
      await snap(field("text"), 1.25)
      chapter(
        "source",
        "Inspect the code",
        "Compare the diagram with the exported TypeScript",
        "Choose More, then switch to code mode to see exactly what the TypeScript export contains. This review is a plan. The project still needs to supply the actions. Wrap long lines or mark a line for discussion. Return to Canvas and the same block is still selected."
      )
      await c("#more")
      await a("code")
      await snap("#source .source-status", 2)
      await c("#source [data-source=wrap]")
      await c("#source [data-line='6']")
      await snap("#source [data-line='6']", 2)
      await a("canvas")
      await snap(node(3))
      chapter(
        "sample",
        "Find a regression",
        "Sample test  /  7 × 3 should be 21",
        "Choose Play. This first test uses a fixed example. Someone replaced multiplication with addition. Start the run. Seven times three should give twenty one, but we got ten. Follow the Yes path to the suggested fix. Nothing was posted."
      )
      await a("play")
      await snap("#sample-diff", 1.4)
      await run()
      await c("#trace summary")
      await dl("#save-run", "sample-run.json")
      await snap(node(3))
      chapter(
        "compare",
        "Run the control",
        "Save a trace, switch examples and compare paths",
        "Run again with the harmless rename. This time, the total stays at twenty one. Only the No path runs. Save run downloads the evidence as a separate file. Closing Play clears the visible trace. Neither sample calls a model or runs pasted code."
      )
      await c("#another-run")
      await sel("#sample-case", "1")
      await snap("#sample-diff")
      await run()
      await dl("#save-run", "control-run.json")
      await esc()
      await snap(node(4))
      chapter(
        "view",
        "Navigate the canvas",
        "Pan  /  zoom  /  actual size  /  fit",
        "To inspect a larger flow, zoom in and drag the background. The wheel pans too. Hold Command or Control while scrolling to zoom around the pointer. The percentage resets to actual size, and Fit brings everything back into view."
      )
      await a("in")
      await a("in")
      await p.mouse.move(494, 406)
      await p.mouse.down()
      for (let i = 1; i <= 4; i++) {
        await p.mouse.move(494 + i * 52, 406 - 22 * i)
        await snap([494 + i * 52, 406 - 22 * i], 0.28, "drag", 20)
      }
      await p.mouse.up()
      await a("out")
      await a("reset")
      await a("fit")
      await snap("#percent")
    },
    library: async () => {
      chapter(
        "filter",
        "Explore Patterns",
        "Combine category, topic, trigger and search",
        "Patterns is the library inside Flows. Its cards range from small primitives to composites and full use cases. Combine filters to find a scheduled research task, then search for Friday. Copy link points to the original pattern."
      )
      await a("guide")
      await c("[data-filter=primitive]")
      await c("[data-filter=composite]")
      await c("[data-filter=recipe]")
      await c("[data-topic=research]")
      await c("[data-trigger=schedule]")
      await fill("#search", "Friday")
      await c(".card:visible [data-pattern=link]")
      await snap(".card:visible h3", 1.2)
      chapter(
        "open",
        "Open an entire pattern",
        "Friday update bot  /  three parallel sources",
        "A card shows the diagram, a description, badges and references. Open flow replaces everything, including the trigger. Here the Friday update collects three sources in parallel. Undo restores the previous canvas in one step."
      )
      await snap(".card:visible .diagram")
      await c(".card:visible [data-pattern=open]")
      await snap(node(1), 1.8)
      await c(node(0))
      await snap(field("days"))
      await a("undo")
      await snap(node(0))
      chapter(
        "insert",
        "Insert only the steps",
        "Use a plus sign for exact placement, including inside a path",
        "To reuse just the steps, pick the plus sign on the Yes path. Choose Insert pattern and find Check suite. The review still starts on a pull request. Its new steps live inside that one path, and a single undo removes the whole insertion."
      )
      await c(".route")
      await a("patterns")
      await fill("#search", "Check suite")
      await c(".card:visible [data-pattern=insert]")
      await snap(".route", 1.7)
      await a("undo")
      await snap(".route")
      chapter(
        "badges",
        "Check what will run",
        "Find approvals or explore core primitives",
        "Reopening the library clears your filters. Approval gated finds a decision anywhere in the flow. Core primitives shows examples with a ready implementation. Other flows can run here too, when the host provides the services they need."
      )
      await a("guide")
      await c("[data-trigger=approval]")
      await snap("#visible-count", 1.3)
      await c("[data-trigger=installed]")
      await snap("#visible-count", 1.5)
      await snap(".card:visible .badges")
      await esc()
      chapter(
        "templates",
        "Choose a starting point",
        "Review  /  research brief  /  weekly digest  /  blank",
        "Templates gives you four starting points. Research brief asks one agent to gather evidence and another to challenge it. Weekly digest adds a scheduled trigger, a tool and a human decision. Blank flow gives you a manual trigger and an empty canvas."
      )
      for (let k of ["research", "digest", "blank"]) {
        await a("templates")
        await a("template-" + k)
        await snap(node(0), 1.2)
      }
    },
    build: async () => {
      chapter(
        "triggers",
        "Set the trigger",
        "Manual requests, UTC schedules and GitHub events",
        "Choose New flow and name it Release brief. Pick Schedule for a Friday morning request in universal time. Switch to Push to watch a branch, or Pull request to specify a base branch and an activity. These choices describe events for a host to register."
      )
      await a("new")
      await a("rename")
      await fill("#name", "Release brief")
      await c(tile("schedule"))
      await sel(field("days"), "5")
      await fill(field("time"), "10:30")
      await snap(node(0))
      await sel(field("kind"), "push")
      await fill(field("text"), "release/*")
      await sel(field("kind"), "pull")
      await sel(field("event"), "synchronize")
      await fill(field("text"), "main")
      await snap(node(0))
      chapter(
        "inputs",
        "Define named inputs",
        "Manual  /  up to eight required values",
        "For a brief we can test right here, switch to Manual. Give the input a key for the prompt and a label for the person running it. Up to eight are allowed. Keys must be unique. Use lowercase letters, digits and hyphens."
      )
      await c(tile("manual"))
      await fill(field("text"), "Release notes and test results")
      await a("add-input")
      await fill("[data-input-field=key]", "project")
      await fill("[data-input-field=label]", "Project name")
      await a("add-input")
      await snap('[data-input-index="1"]')
      await a("remove-input-1")
      await snap("[data-input-field=key]")
      chapter(
        "agent",
        "Write an agent instruction",
        "Search the block library and insert a named value",
        "Press slash to search the block library. Add an agent and give it the role of release editor. Place the cursor where the project belongs. Clicking its chip inserts a reference. Play will substitute the value for this run."
      )
      await esc()
      await p.keyboard.press("/")
      await fill("#find", "agent")
      await c(tile("agent"))
      await fill("#find", "")
      await fill(field("name"), "Review release")
      await fill(field("role"), "Release editor")
      await fill(field("text"), "List verified changes for ")
      await p.keyboard.press("End")
      await c("[data-bind-key=project]")
      await snap(field("text"), 1.3)
      chapter(
        "format",
        "Specify the expected output",
        "Free text  /  checklist  /  JSON fields  /  verdict choices",
        "Expected output adds structure to the instruction. Ask for a checklist, request named fields, or define a set of verdicts. These are instructions for the model. If a later action needs strict validation, enforce it there."
      )
      for (let [k, v] of [
        ["checklist", "Tests, Docs"],
        ["verdict", "Ready, Blocked"],
        ["json", "changes, risks"]
      ]) {
        await sel(field("format"), k)
        await fill(field("fields"), v)
        await snap(field("fields"))
      }
      chapter(
        "wire",
        "Pass results between blocks",
        "Drag a port to a later block or insert a chip into its prompt",
        "Add an output step and drag the reviewer’s arrow to it. The dotted line identifies the source. Renaming the source keeps the connection. You can also drag a chip into a prompt. After a group, use its combined result. A sibling path cannot supply a value directly."
      )
      await a("after")
      await c(pick("output"))
      await fill(field("name"), "Return brief")
      await fill(field("text"), "Summarize the verified changes.")
      await drag('[data-output="1"]', node(2))
      await snap(field("text"), 1.35)
      await c(node(1))
      await fill(field("name"), "Verify changes")
      await c(node(2))
      await drag("[data-bind-key=project]", field("text"))
      await snap(field("text"), 1.3)
      chapter(
        "repair",
        "Repair a broken connection",
        "Preview points to the affected block",
        "Delete the source and watch the downstream block. Preview takes us straight to the broken reference. Undo restores the source and its link. Check the Markdown again before sharing it."
      )
      await c(node(1))
      await a("delete")
      await a("preview")
      await snap("#notice", 1.3)
      await a("undo")
      await a("preview")
      await snap("#popup pre", 1.4)
      await esc()
      chapter(
        "settings",
        "Set skill metadata",
        "Activation, tools, capabilities and model preference",
        "Skill settings separates the machine name from the display title. Describe when to activate the skill, list allowed tools and capabilities, and set a preferred model. Disable automatic invocation if you want to call it explicitly. The host still controls permissions."
      )
      await a("skill-settings")
      for (let [k, v] of Object.entries({
        slug: "release-brief",
        description: "Prepare a release brief from verified changes.",
        allowedTools: "Read Grep",
        capabilities: "git.read, fs.read",
        model: "claude-sonnet-4-6"
      }))
        await fill("input[name=" + k + "]", v)
      await c("[name=disableModelInvocation]")
      await a("save-skill-settings")
      await a("preview")
      await snap("#popup pre", 1.3)
      await esc()
      chapter(
        "dry",
        "Rehearse a handoff",
        "Dry run  /  pause and replace simulated output",
        "Play this draft in dry run mode. The missing project name blocks the first attempt. Fill it in and pause on each model step. Now replace the simulated answer with a specific test result. The next prompt shows exactly what it receives."
      )
      await a("play")
      await c("#start-run")
      await fill("[data-run-input=project]", "Atlas")
      await fill("#run-input", "Fixed checkout totals.")
      await c("#step-through")
      await c("#start-run")
      await fill(".question textarea", "Checkout totals fixed. All 12 tests pass.", 1.35)
      await c(btn("Continue"))
      await snap(".question textarea", 1.5)
      await c(btn("Continue"))
      await done()
      await esc()
      await a("templates")
      await dl(act("save"), "release-brief.json")
      await esc()
    },
    logic: async () => {
      chapter(
        "move",
        "Rearrange the outline",
        "Drag, duplicate, move to a slot, delete and redo",
        "Drag a tool from the library onto the trigger to insert it first. Drag again to reorder it. Duplicate makes an independent copy. Move lets you choose a precise destination with a plus sign. A control block carries its contents along."
      )
      await a("deselect")
      await drag(tile("tool"), node(0))
      await drag(node(1), node(2))
      await c(node(2))
      await a("duplicate")
      await a("move")
      await c('[data-slot="0"]')
      await c(node(1))
      await a("delete")
      await a("undo")
      await a("redo")
      await snap(node(2))
      chapter(
        "paths",
        "Edit decision paths",
        "Name a path, add up to six and remove empty extras",
        "Select a decision to rename its paths. Add a third option for cases that need help. Preview catches the empty path. Fill it from the inspector or remove an empty extra. Branches and parallel groups each support up to six paths."
      )
      await c(node(3))
      await fill('[data-lane="0"]', "Fix needed")
      await a("extend")
      await fill('[data-lane="2"]', "Escalate")
      await a("preview")
      await snap("#notice")
      await a("drop-2")
      await snap('[data-lane="0"]')
      chapter(
        "route",
        "Choose a branch by hand",
        "A tool waits for a result before the decision",
        "In a dry run, a tool step waits for you to provide the result. Paste an authorized result here. Choose Fix needed at the decision. Watch the trace follow just that path and leave the other output untouched."
      )
      await c(node(2))
      await fill(field("role"), "Test runner")
      await fill(field("text"), "Run the subtotal tests.")
      await a("play")
      await fill("#run-input", "Check the updated cart.")
      await c("#start-run")
      await fill(".question textarea", "Expected 21, received 10.")
      await c(btn("Continue"))
      await c(btn("Fix needed"))
      await done()
      await esc()
      chapter(
        "gate",
        "Approve, decline or stop",
        "Weekly digest  /  the decision controls the next step",
        "The weekly digest is a useful safety check. We can stop while the tool is waiting. Run again, paste the result, and decline the draft. The final step stays untouched. On the next attempt, approve it and watch the output complete."
      )
      await a("templates")
      await a("template-digest")
      await c(node(3))
      await snap(field("text"))
      await a("play")
      await fill("#run-input", "This week")
      await c("#start-run")
      await c("#stop-run")
      await snap("#run-status")
      for (let k of ["Decline", "Approve"]) {
        await c("#another-run")
        await c("#start-run")
        await fill(".question textarea", "Fix subtotal. Add regression test.")
        await c(btn("Continue"))
        await c(btn(k))
        await done(1.2)
      }
      await esc()
      chapter(
        "join",
        "Combine parallel results",
        "Research brief  /  two paths and a join",
        "In Research brief, look at the instruction on the parallel block. It tells the agent how to combine the evidence. Name the paths, run the outline, and inspect how both results feed the join before the final brief."
      )
      await a("templates")
      await a("template-research")
      await c(node(1))
      await fill('[data-lane="0"]', "Evidence")
      await fill('[data-lane="1"]', "Critique")
      await fill(field("text"), "Keep supported claims. Flag contradictions.")
      await a("play")
      await fill("#run-input", "Does faster checkout reduce cancellations?")
      await run()
      await snap("#trace details:nth-child(4) summary")
      await esc()
    },
    generate: async () => {
      chapter(
        "compose",
        "Generate an outline",
        "Separate steps with “then” or a new line",
        "Generate turns a description into an editable proposal. Try the pull request example for a condition, then switch to the weekly digest for parallel work. The quick parser needs no download. Changing the description invalidates the old proposal. Use this flow accepts it as one edit."
      )
      await c("#more")
      await a("generate")
      await c('[data-example="1"]')
      await c("#generate")
      await snap("#proposal .outline")
      await c('[data-example="0"]')
      await c("#generate")
      await snap("#proposal .outline")
      await c("#use-draft")
      await snap(node(1))
      await a("undo")
      chapter(
        "pattern-gen",
        "Generate from an exact name",
        "Monday at 10:00 UTC  /  Check suite",
        "Mention a pattern by its exact name to reuse it on a schedule. Here Check suite becomes a Monday morning task. Inspect the steps before accepting. Closing this dialog leaves your current flow intact."
      )
      await c("#more")
      await a("generate")
      await fill("#description", "Every Monday at 10:00 UTC, use the Check suite pattern.")
      await c("#generate")
      await snap("#proposal .outline", 1.45)
      await c("#composer .heading button")
      await snap(node(1))
      chapter(
        "repeat",
        "Build and test a repeat loop",
        "Set a stop condition and a hard limit of 1–20 passes",
        "The revision example creates a loop. Select Repeat, set a hard limit of two, and inspect the slot inside the loop. In dry run, answer No to revise once more. Then answer Yes to exit. A limit protects against a condition that never becomes true."
      )
      await c("#more")
      await a("generate")
      await c('[data-example="2"]')
      await c("#generate")
      await c("#use-draft")
      await c(node(1))
      await fill(field("limit"), "2")
      await a("lane-0")
      await snap(pick("agent"))
      await esc()
      await a("play")
      await fill("#run-input", "Shorten the release announcement.")
      await c("#start-run")
      await c(btn("No"))
      await c(btn("Yes"))
      await done()
      await esc()
    }
  }
  for (let k of process.argv.slice(2)) {
    groupStart(k)
    await go()
    await p.evaluate((intro) => {
      localStorage.clear()
      if (!intro) localStorage.setItem("smithers.flows.welcome.v1", "seen")
    }, k === "intro")
    await go()
    await sections[k]()
  }
})
