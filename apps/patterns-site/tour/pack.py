import zipfile, pathlib, csv, json, re

base = pathlib.Path("..")
target = base / "Smithers-Flows-Tour.zip"
files = [f for f in base.iterdir() if f.is_file() and f != target and not f.name.startswith(".")]
for d in ["patterns", "clips", "examples"]:
    files.extend(f for f in (base / d).iterdir() if f.is_file() and not f.name.startswith("."))
for d in ["Features.md", "Transcript.md"]:
    for ref in re.findall(r"\]\(([^)]+)\)", (base / d).read_text()):
        if not ref.startswith("http"):
            assert (base / ref.split("#")[0]).exists(), ref
for d, n in [
    (
        "Features.csv",
        sum(1 for x in open("inventory.txt"))
        + sum(s["group"] == "live" for s in json.load(open("timeline.json"))),
    ),
    ("Patterns.csv", len(json.load(open("catalog.json")))),
]:
    rows = list(csv.DictReader(open(base / d, encoding="utf-8-sig")))
    assert len(rows) == n
    for row in rows:
        assert (base / row["GIF"]).exists()
with zipfile.ZipFile(target, "w") as z:
    for f in files:
        z.write(
            f,
            "Smithers Flows/" + str(f.relative_to(base)),
            compress_type=zipfile.ZIP_STORED if f.suffix in [".mp4", ".zip"] else zipfile.ZIP_DEFLATED,
        )
with zipfile.ZipFile(target) as z:
    assert z.testzip() is None
    print(len(z.namelist()), "files verified")
