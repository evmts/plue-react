from timeline import short
from pathlib import Path
import csv, collections, os, json

seq = json.load(open("timeline.json"))
patterns = json.load(open("catalog.json"))
tools = json.load(open("tools.json"))
groups = {
    "connect": "Live setup", "observe": "Inbox", "compare": "History and evals", "children": "Subflows", "actions": "Connectors", "sourceedit": "Code and installation",
    "intro": "Orientation",
    "library": "Patterns",
    "morelib": "Patterns",
    "build": "Build a flow",
    "logic": "Logic and tools",
    "morelogic": "Logic and tools",
    "generate": "Generation",
    "model": "Model options",
    "routing": "Model options",
    "files": "Drafts and sharing",
    "mcp": "Connect an agent",
    "mobile": "Mobile",
    "export": "Export and install",
    "live": "Core primitives",
    "resume": "Pending work",
    "end": "Recap",
}
commit = os.environ["TOUR_COMMIT"]
source = "https://github.com/smithersai/smithers/tree/" + commit + "/apps/patterns-site"
docs = "https://github.com/smithersai/smithers/blob/" + commit + "/apps/mvp/docs/features/"
by = collections.defaultdict(list)
for row in open("inventory.txt"):
    k, title, body = row.strip().split("|")
    by[k].append((title, body))
for s in seq:
    if s["group"] == "live":
        by[s["key"]].append((s["title"], s["speech"]))
    s["section"] = groups[s["group"]]
    s["time"] = short(s["start"])
    s["features"] = by[s["key"]]
    del s["shots"]
    assert s["features"], s["key"]
lookup = {s["key"]: s for s in seq}
assert set(lookup) == set(by)
N = sum(len(i) for i in by.values())
root = "https://flows.smithers.sh/"


def md(t):
    return t.replace("|", "\\|").replace("\n", " ")


def writecsv(name, cols, rows):
    with open("../" + name, "w", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(cols)
        w.writerows(rows)


writecsv(
    "Features.csv",
    ["Section", "Chapter", "Start", "Control or behavior", "How it works", "GIF"],
    [
        [s["section"], s["num"], s["time"], a, b, "clips/" + s["key"] + ".gif"]
        for s in seq
        for a, b in s["features"]
    ],
)
writecsv(
    "Patterns.csv",
    [
        "Pattern",
        "Category",
        "Topic",
        "Trigger",
        "Approval gate",
        "Installed program",
        "Blocks",
        "Purpose",
        "Steps in outline order",
        "Open Flows",
        "GIF",
    ],
    [
        [
            x["name"],
            x["section"],
            x["topic"],
            x["triggerKind"],
            x["hasApproval"],
            x["installed"],
            x["count"],
            x["description"],
            " → ".join(x["order"]),
            root + "?pattern=" + x["id"],
            "patterns/" + x["id"] + ".gif",
        ]
        for x in patterns
    ],
)
scope = "This tour captures the local Flows editor in a fresh Chromium profile. A synthetic host supplies the account, repository and agents for the setup demonstration. It compresses waits and adds a pointer. The build manifest records the source revision, runtime and voice."
limits = "Cloud execution and signed-in saved-agent planning stop at setup. The MCP bridge, API adapter and connected-host callbacks run locally against sample data. No GitHub event, external tool action, installation command or deployment was sent to a real project. The catalog GIFs show the canvas, first block and Markdown for every pattern. Installed browser programs have additional execution clips."
intro = "Flows turns a procedure into an editable outline and an agent skill. A trigger describes how the work starts. Actions produce results, logic controls which steps run, and outputs describe the response. Patterns is the built-in library. Opening a draft does not connect an account, schedule a job or publish a result."
out = [
    "# Smithers Flows · UI field guide",
    "",
    intro,
    "",
    "[Watch the tour](Flows.mp4) · [Open the searchable guide](index.html) · [Play the full GIF](Flows.gif) · [Open the product](https://flows.smithers.sh/)",
    "",
    "## What a run proves",
    "",
    "| Mode | What happens |",
    "|---|---|",
    "| Sample test | The unedited review starter runs fixed arithmetic examples. It never posts a review. |",
    "| Dry run | The engine resolves prompts, accepts mock outputs and waits for your choices. |",
    "| Model | Local, compatible API or connected host inference generates answers. Inspect them even when the run completes. |",
    "| Installed program | A matching example actually executes its actions on the selected host. The trace identifies that execution. |",
    "| Export | Markdown instructs the agent. General TypeScript needs implementations. Events and permissions require a host. |",
    "",
    f"**Try the counterexample at {lookup['manual-path']['time']}.** The input contains “apricot,” yet the on-device model selects No. Approving the sample lets the run finish. Repeat it using [the editable draft](examples/route.json) and choose the path yourself. A single example cannot establish a model’s error rate.",
    "",
    "## Coverage",
    "",
    "%s %s" % (scope, limits),
    "",
    f"**{N} entries** across {len(seq)} chapters. Each GIF covers the related controls in that chapter. Some limits, shortcuts and integration details are documented in text.",
    "",
    "[Feature spreadsheet](Features.csv) · [All patterns](Patterns.csv) · [Transcript](Transcript.md) · [Captions](Flows.srt)",
    "",
    "## Try the recorded examples",
    "",
    "Choose New flow → Patterns → My flows → Open draft and select [release brief](examples/release-brief.json), [two simultaneous tools](examples/compare-evidence.json), [routing](examples/route.json), [research](examples/research.json) or [nested limits](examples/nested-checks.json). The last intentionally exceeds the action budget. Compare [regression](examples/sample-run.json), [control](examples/control-run.json) and [browser](examples/browser-run.json) receipts. Inspect the [exported ZIP](examples/review.zip) or [implemented greeting](examples/greeting.ts).",
]
last = ""
trans = ["# Smithers Flows · Transcript", ""]
for s in seq:
    k = s["key"]
    tt = s["time"]
    sec = s["section"]
    title = s["title"]
    if sec != last:
        out += ["", "## " + sec, ""]
        last = sec
    out += [
        f"### {s['num']:02} · {title}",
        "",
        f"[{tt} in the video](Flows.mp4#t={s['start']:.2f}) · [Watch GIF](clips/{k}.gif)"
        + (f" · [Open pattern]({root}?pattern={k})" if s["group"] == "live" else ""),
        "",
    ]
    for a, b in by[k]:
        out.append(f"- **{a}** — {b}")
    out += [""]
    trans.extend([f"## [{tt}](Flows.mp4#t={s['start']:.2f}) · {title}", "", s["speech"], ""])
out.extend(
    [
        "",
        "## MCP reference",
        "",
        "These tools are available in the local worker. Some require a connected session. The recording demonstrates a subset.",
        "",
    ]
)
for name, desc in tools["tools"].items():
    out.append(f"- `{name}` — " + desc)
out.extend(["", "The readable resources are listed below.", ""])
for res in tools["resources"]:
    out.append("- `" + res["uri"] + "` — " + res["name"])
out.extend(
    [
        "",
        "## Pattern directory",
        "",
        "Choose the title for the live product or the GIF for a local walkthrough. Each directory GIF cycles through three views. Installed examples also have a run clip.",
    ]
)
last = ""
for x in patterns:
    if x["section"] != last:
        last = x["section"]
        out.extend(
            ["", "### " + last, "", "| Pattern | Purpose | Trigger | Watch |", "|---|---|---|---|"]
        )
    k = x["id"]
    run = f" · [Run](clips/{k}.gif)" if x["installed"] else ""
    out.append(
        f"| [{md(x['name'])}]({root}?pattern={k}) | {md(x['description'])} | {x['triggerKind']} | [GIF](patterns/{k}.gif){run} |"
    )
out.extend(
    [
        "",
        "## Verification",
        "",
        f"[Source snapshot]({source}) · [Studio guide]({docs}patterns-studio.md) · [Installed programs]({docs}flows-live-host.md) · [Legacy recovery](https://patterns.smithers.sh/recover.html)",
        "",
        "Every library card opened and passed a Markdown export, import and re-export check. Generated TypeScript requires separate testing.",
    ]
)
open("../Features.md", "w").write("\n".join(out) + "\n")
open("../Transcript.md", "w").write("\n".join(trans))
data = json.dumps([seq, patterns], ensure_ascii=False).replace("</", "<\\/")
samples = json.load(open("samples.json"))
samples.update(
    {
        "simple-workflow": ["Name", "Ada"],
        "race-first-to-settle": ["Text to compress", "Ready for the Friday release."],
        "durable-timer": ["Reminder", '{"seconds":3,"message":"Check the build."}'],
    }
)
caps = []


def sec(t):
    h, m, s = t.replace(",", ".").split(":")
    return int(h) * 3600 + int(m) * 60 + float(s)


for chunk in open("../Flows.srt").read().strip().split("\n\n"):
    _, ts, txt = chunk.split("\n", 2)
    a, b = map(sec, ts.split(" --> "))
    assert b > a
    caps.append([a, b, txt])
html = (
    Path(__file__)
    .with_name("viewer.html")
    .read_text()
    .replace("@@STYLE@@", Path(__file__).with_name("viewer.css").read_text())
    .replace("@@DATA@@", data)
    .replace("@@SAMPLES@@", json.dumps(samples).replace("</", "<\\/"))
    .replace("@@CC@@", json.dumps(caps).replace("</", "<\\/"))
    .replace("@@COUNT@@", str(N))
    .replace("@@SCOPE@@", scope)
    .replace("@@LIMITS@@", limits)
    .replace("@@SOURCE@@", source)
)
html = (
    html.replace("@@DURATION@@", short(round(sum(x["len"] for x in seq))))
    .replace("@@ROUTE@@", lookup["manual-path"]["time"])
    .replace("@@SIZE@@", str(len(patterns)))
    .replace("@@INSTALLED@@", str(sum(x["installed"] for x in patterns)))
)
open("../index.html", "w").write(html)
print(N, len(seq), len(patterns))
