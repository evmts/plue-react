import json

for group in [
    "intro",
    "routing",
    "logic",
    "morelib",
    "mcp",
    "resume",
    "library",
    "build",
    "model",
    "export",
    "end",
]:
    f = "logs/" + group + ".json"
    data = json.load(open(f))
    for s in data:
        k = s["key"]
        if k == "read":
            s["speech"] = (
                "Choose your coding agent to get a recommendation, browse patterns, or explore a sample. Let’s check a pull request before posting anything on GitHub. Read from the orange trigger to the purple reviewer. The blue question decides which green response to draft."
            )
            for shot, v in zip(s["shots"], [4.2, 1.5, 3.9, 1.1, 1.0, 1.1, 1.1, 1.0, 1.8]):
                shot["w"] = v
        if k == "manual-path":
            s["speech"] = (
                "Watch this decision closely. The question asks whether our order mentions apricot. It clearly does. Yet the local model takes the No path, and the run still completes when I approve the sample. Run again with manual routing. I can choose Yes myself, then decline the order. A completed run alone cannot tell us whether the decision was right."
            )
            s["tip"] = "The request says “apricot” but the model chooses No"
            for shot, v in zip(
                s["shots"], [1.3, 1.2, 1.2, 1, 1.1, 2.8, 1.2, 2.4, 1.3, 1.6, 1.1, 1.6, 1.6, 2.4]
            ):
                shot["w"] = v
        if k == "filter":
            s["speech"] = (
                "Patterns used to be the name of the site. Now it’s the library inside Flows. Its categories include primitives, composites and use cases. Combine category, topic and trigger filters, then search for Friday. Copy link points to the original pattern."
            )
        if k == "open":
            s["shots"][0]["w"] = 1.7
            s["shots"][1]["w"] = 1.0
        if k == "format":
            s["speech"] = (
                "Expected output adds structure to the instruction. Ask for a checklist, define verdicts like ready and blocked, or request named fields. These instructions guide the model. Enforce strict validation in the action that needs it."
            )
        if k == "dry":
            s["shots"] = s["shots"][:-2]
        if k == "copylink":
            s["speech"] = s["speech"].replace(
                "There’s another way to insert.", "You can also insert after the selection."
            )
        if k == "revoke":
            s["speech"] = (
                "New token invalidates the previous prompt. Disconnect revokes this session altogether. The button changes back to Start live session, ready for a fresh connection."
            )
        if k == "cloud":
            s["speech"] = s["speech"].replace("for the examples that follow", "for the working examples")
        if k == "agent-plan":
            s["speech"] = (
                "The saved agent button opens Smithers Agents in a separate window. Only the description is handed off. Review the request there before running it. A returned plan comes back here for review. We stop at the handoff without using a signed in agent."
            )
        if k == "recap":
            s["speech"] = (
                "Back at the review, think about the subtotal and the apricot. In one, a fixed check caught the bug. In the other, the model made the wrong call. Save the draft, test both outcomes, and inspect the trace. When you take the skill into your project, register the trigger and enforce permissions on the host."
            )
    json.dump(data, open(f, "w"))
