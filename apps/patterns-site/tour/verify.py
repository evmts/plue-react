from PIL import Image
import zipfile, subprocess, json, concurrent.futures

seq = json.load(open("timeline.json"))
catalog = json.load(open("catalog.json"))
v = json.loads(
    subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_chapters", "-show_streams", "-of", "json", "../Flows.mp4"]
    )
)
assert len(v["chapters"]) == len(seq)
assert len(set(s["key"] for s in seq)) == len(seq)
assert [s["codec_type"] for s in v["streams"][:3]] == ["video", "audio", "subtitle"]
assert (v["streams"][0]["width"], v["streams"][0]["height"]) == (1920, 1080)
for c, s in zip(v["chapters"], seq):
    assert c["tags"]["title"] == s["title"] and abs(float(c["start_time"]) - s["start"]) < 0.002
assert abs(float(v["streams"][0]["duration"]) - float(v["streams"][1]["duration"])) < 0.02
assert int(v["streams"][0]["nb_frames"]) == sum(s["frames"] for s in seq)
assert len(set(c["id"] for c in catalog)) == len(catalog) > 0
assert {c["id"] for c in catalog if c["installed"]} == {s["key"] for s in seq if s["group"] == "live"}


def verify(f):
    img = Image.open(f)
    assert img.size == (1120, 630) and img.info["loop"] == 0
    dur = 0
    for j in range(img.n_frames):
        img.seek(j)
        img.load()
        dur += img.info["duration"]
    assert img.n_frames >= 3 and dur > 1000
    return (img.n_frames, dur)


files = ["../clips/" + s["key"] + ".gif" for s in seq] + [
    "../patterns/" + c["id"] + ".gif" for c in catalog
]
with concurrent.futures.ThreadPoolExecutor(3) as ex:
    allf = list(ex.map(verify, files))
print("GIF files verified", len(allf), sum(f for f, d in allf), "frames", verify("../Flows.gif"))
with zipfile.ZipFile("../examples/review.zip") as z:
    assert z.testzip() == None
    for name in z.namelist():
        if name.endswith("SKILL.md"):
            assert z.read(name) == open("../examples/SKILL.md", "rb").read()
        if name.endswith(".ts"):
            assert z.read(name) == open("../examples/flow.ts", "rb").read()
        if name.endswith("json"):
            assert json.loads(z.read(name)) == json.load(open("../examples/trigger.json"))
print("All checks passed")
