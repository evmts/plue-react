require("./rec.cjs")(async () => {
  const { definitions } = await import("../site/live-request.mjs")
  const data = [
    [
      "simple-workflow",
      "A name goes in, a greeting comes back",
      "Start with Simple Workflow. Type Ada and run it here. The greeting comes from a real action. The receipt identifies this particular execution."
    ],
    [
      "task",
      "A typed result from a hex color",
      "Task decodes a color into red, green and blue. A second action receives those three numbers and turns them into structured text."
    ],
    [
      "sequence",
      "Normalize tags, then encode a query",
      "Sequence cleans up tags before it builds a query. Notice how the duplicate disappears, while the plus signs and ampersand survive as encoded characters."
    ],
    [
      "parallel",
      "Three independent jobs, one ordered manifest",
      "Parallel fingerprints three strings independently. Each lane has its own timing. When they join, the manifest preserves the original order."
    ],
    [
      "branch",
      "Try a leap day twice",
      "Branch runs exactly one path. February twenty ninth exists in twenty twenty eight. Change the year to twenty twenty seven, and the other path explains the problem.",
      "2027-02-29"
    ],
    [
      "loop",
      "Trim one filler word per pass",
      "Loop trims one filler word at a time. The first draft meets its word target. With a tighter limit, three passes run out and you keep the unfinished text.",
      JSON.stringify({ draft: "really very just too long", limit: 1 })
    ],
    [
      "optional-step",
      "Keep the required result when parsing fails",
      "Optional Step counts bytes even when it cannot read the input as structured data. Watch what happens when we replace the object with one Greek letter.",
      "λ"
    ],
    [
      "try-catch-finally",
      "Inspect recovery and cleanup",
      "Here a malformed escape breaks decoding. Catch keeps the original text. Finally releases the reader once. Fix the input, and the decoded word comes through.",
      "Caf%C3%A9"
    ],
    [
      "race-first-to-settle",
      "The first settlement wins, even a failure",
      "Race starts three compressors on the same text. The first one to finish decides the result, even if it fails. The smallest file has no special advantage."
    ],
    [
      "hedging-first-to-succeed",
      "The first successful decoder wins",
      "Hedging takes a different approach. A decoder can fail and the others keep going. The first one to recover readable text wins."
    ],
    [
      "quorum-k-of-n-join",
      "Two of three latency checks must pass",
      "Quorum compares each group’s ninety fifth percentile to a ceiling. Two passing groups are enough. Lower the ceiling, and two breaches make success impossible.",
      JSON.stringify({ limitMs: 5, A: [6], B: [2], C: [8] })
    ],
    [
      "retry-with-backoff",
      "Inspect attempts, deadlines and the retry budget",
      "Retry with backoff handles a busy journal. The first writer holds it briefly. A second writer waits and tries again. Give it only one attempt, and the budget runs out.",
      '{"id":"a","entry":"Ready","attempts":1,"deadlineMs":300}'
    ],
    [
      "timeout-and-fallback",
      "Compare an estimate with an exact result",
      "Timeout and Fallback sets a deadline on a text comparison. A tight budget can give us a range. With more time, changing kitten to sitting takes exactly three edits.",
      '{"from":"kitten","to":"sitting","deadlineMs":500}'
    ],
    [
      "subflow",
      "A child counts words, the parent estimates time",
      "Subflow sends only the article to a child workflow. The child counts words under its own execution identifier. The parent applies its private reading speed."
    ],
    [
      "continue-as-new",
      "Carry totals across execution boundaries",
      "Continue as New processes shipments in small batches. Each execution passes its progress to the next. Shipment A appears twice, but it only contributes eight units once."
    ],
    [
      "human-approval",
      "Approve a note, then deny its replacement",
      "Human Approval pauses on a proposed note. We can reload and still finish the review. Approve the first version, then deny a replacement. The original note stays in the browser until we delete the local record."
    ],
    [
      "human-task",
      "Validate a form before submitting the decision",
      "Human Task builds a form from a schema. Give Ada a high priority issue. Zero hours fails validation, so we can fix the estimate before submitting. The receipt records the answer without changing an issue tracker."
    ],
    [
      "wait-for-signal",
      "Match a topic to a waiting execution",
      "Wait for Signal parks an execution on a topic. A different topic gets rejected. Send the matching build event and the flow resumes. Another tab on this origin can deliver it too."
    ],
    [
      "durable-timer",
      "Stop, reopen, then resume the same reminder",
      "Durable Timer saves an absolute deadline. Stop waiting and open it again. The same reminder resumes, even if its deadline has passed. A closed browser has to reopen to deliver it."
    ],
    [
      "durable-memory",
      "Keep the best word count for each notebook",
      "Durable Memory remembers a notebook’s best word count. Try a shorter draft. The new count drops to two, but the previous best stays at five.",
      '{"scope":"docs","draft":"Short version."}'
    ],
    [
      "idempotent-side-effects",
      "Replay, undo and replay again",
      "The last example saves a bookmark under a request key. Repeating that request avoids a second write. Undo removes the bookmark. Replay the original save, and the reversal still stands. A new save needs a new key."
    ]
  ]
  for (let [i, [id, tip, speech, again]] of data.entries()) {
    if (process.argv.length > 2 && !process.argv.slice(2).includes(id)) continue
    groupStart("live" + String(i + 1).padStart(2, "0"))
    chapter(id, definitions.find((x) => x.id === id).name, tip, speech)
    await go(id)
    await a("play", 1)
    await wait(200)
    if (i === 0 || i === 8) await fill("#run-input", i ? "Ready for the Friday release." : "Ada")
    if (i === 18) await fill("#run-input", '{"seconds":3,"message":"Check the build."}')
    await c("#start-run", 1.1)
    if (i === 15) {
      await snap(".review-note textarea")
      await p.reload()
      await a("play")
      await wait(300)
      await c("#start-run")
      await fill(".review-note textarea", "Reviewed")
      await c(btn("Approve and save"))
    }
    if (i === 16) {
      await fill("[name=owner]", "Ada")
      await sel("[name=priority]", "high")
      await fill("[name=hours]", "0")
      await c(btn("Submit triage"))
      await fill("[name=hours]", "4", 1.3)
      await c(btn("Submit triage"))
    }
    if (i === 17) {
      await fill("[name=topic]", "build.failed")
      await fill("[name=message]", "Release candidate 42")
      await c(btn("Send signal"))
      await fill("[name=topic]", "build.ready", 1.3)
      await c(btn("Send signal"))
    }
    if (i === 18) {
      await c("#stop-run")
      await c("#another-run")
      await wait(200)
      await c(btn("Resume timer"))
      await snap("#run-status")
    }
    await done(1.65)
    if (i < 15) {
      const ix = [1, 1, 1, 2, 2, 2, 1, 1, 2, 1, 2, 2, 1, 2, 2][i]
      const row = p.locator("#trace details").nth(ix)
      if ((await row.count()) && !(await row.evaluate((e) => e.open))) {
        await c(row.locator("summary"))
        await snap(row.locator("div").first(), 1.4)
      }
    }
    if (i === 0) await dl("#save-run", "browser-run.json")
    if (i === 15) {
      await c("#another-run")
      await fill("#run-input", "Replace with unreviewed notes")
      await c("#start-run")
      await c(btn("Deny"))
      await done()
      await c("#another-run")
      await c(btn("Delete local record"))
      await snap("#run-input")
    }
    if (again) {
      await c("#another-run")
      await fill("#run-input", again)
      await run()
      if (i === 12) {
        await c(p.locator("#trace summary").last())
        await snap(p.locator("#trace details").last())
      }
    }
    if (i === 20) {
      for (let action of ["save", "undo", "save"]) {
        await c("#another-run")
        await fill("#run-input", JSON.stringify({ id: "guide", url: "https://smithers.sh/", action }))
        await run()
      }
    }
  }
})
