import json, glob, subprocess, os

for file in sorted(glob.glob("logs/*.json")):
    for s in json.load(open(file)):
        name = "audio/" + s["key"]
        if (
            os.path.exists(name + ".aiff")
            and os.path.exists(name + ".txt")
            and open(name + ".txt").read() == s["speech"]
        ):
            continue
        txt = s["speech"]
        for a, b in [
            ("MCP", "M C P"),
            ("API", "A P I"),
            ("JSON", "jay son"),
            ("UTC", "U T C"),
            ("URL", "U R L"),
            ("GitHub", "Git Hub"),
            ("TypeScript", "Type Script"),
            ("SKILL.md", "skill dot M D"),
            ("Qwen", "Kwen"),
            ("ZIP", "zip"),
            ("Markdown", "Mark down"),
            ("Ollama", "Oh llama"),
            ("AI", "A I"),
        ]:
            txt = txt.replace(a, b)
        subprocess.run(
            [
                "say",
                "-v",
                os.environ.get("TOUR_VOICE", "Ava (Premium)"),
                "-r",
                "166",
                "-o",
                name + ".aiff",
                txt,
            ],
            check=True,
        )
        open(name + ".txt", "w").write(s["speech"])
        print(name, flush=True)
