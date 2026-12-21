import json, wave, array, math, re, subprocess, os

FPS = 15


def stamp(t):
    t = round(t * 1000)
    return f"{t//3600000:02}:{t//60000%60:02}:{t//1000%60:02},{t%1000:03}"


def short(t):
    return f"{int(t)//60:02}:{int(t)%60:02}"


def read():
    seq = []
    for f in [
        "intro",
        "connect", "observe", "compare", "children", "actions", "sourceedit",
        "library",
        "morelib",
        "build",
        "logic",
        "morelogic",
        "generate",
        "model",
        "routing",
        "files",
        "mcp",
        "mobile",
        "export",
        *["live%02d" % n for n in range(1, len(json.load(open("samples.json"))) + 1)],
        "resume",
        "end",
    ]:
        for s in json.load(open("logs/" + f + ".json")):
            seq.append(dict(s, group=f if not f.startswith("live") else "live"))
    return seq


if __name__ == "__main__":
    subs = []
    seq = read()
    frames = 0
    chapters = [
        ";FFMETADATA1",
        "title=Smithers Flows | The complete UI tour",
        "artist=Smithers Flows walkthrough",
    ]
    srt = 0
    with wave.open("narration.wav", "wb") as dest:
        rate = 24000
        lead = round(0.34 * rate)
        suffix = ".wav" if os.environ["TOUR_VOICE"].startswith("kokoro:") else ".aiff"
        dest.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        for i, s in enumerate(seq):
            s["num"] = i + 1
            name = "audio/" + s["key"] + suffix
            pcm = array.array(
                "h",
                subprocess.check_output(
                    [
                        "ffmpeg",
                        "-loglevel",
                        "error",
                        "-i",
                        name,
                        "-f",
                        "s16le",
                        "-ar",
                        str(rate),
                        "-ac",
                        "1",
                        "pipe:1",
                    ]
                ),
            )
            # Preserve margin around the narrator’s first and last phonemes.
            idx = [k for k, v in enumerate(pcm) if abs(v) > 45]
            pcm = pcm[max(0, idx[0] - rate // 10) : idx[-1] + rate // 10]
            speechlen = len(pcm) / rate
            t0 = frames / FPS
            length = math.ceil((speechlen + 1.08) * FPS)
            s.update(start=t0, frames=length, len=length / FPS)
            weights = [shot["w"] for shot in s["shots"]]
            weights[-1] *= 1.18
            acc = 0
            prev = 0
            for shot, w in zip(s["shots"], weights):
                acc += w
                end = round(length * acc / sum(weights))
                shot["n"] = end - prev
                prev = end
            assert prev == length
            frames += length
            dest.writeframes(
                bytes(2 * lead) + pcm.tobytes() + bytes(2 * (length * rate // FPS - len(pcm) - lead))
            )
            chapters.extend(
                [
                    "[CHAPTER]",
                    "TIMEBASE=1/1000",
                    f"START={round(t0*1000)}",
                    f"END={round(frames*1000/FPS)}",
                    "title=" + s["title"],
                ]
            )
            # Phrase boundaries follow sentence pauses where possible.
            pieces = re.split(r"(?<=[.?!]) +", s["speech"])
            units = []
            for st in pieces:
                while len(st) > 77:
                    n = min(
                        [q.start() for q in re.finditer(" ", st)],
                        key=lambda p: abs(p - min(65, len(st) / 2)) - (10 if st[p - 1] == "," else 0),
                    )
                    units.append(st[:n])
                    st = st[n + 1 :]
                units.append(st)
            weights = [len(u) + 6 if u[-1] in ".!?" else len(u) for u in units]
            acc = 0
            prev = 0.27
            silence = [
                x / 100
                for x in range(4, int(speechlen * 100) - 4, 2)
                if max(map(abs, pcm[int(rate * (x - 4) / 100) : int(rate * (x + 4) / 100)])) < 110
            ]
            for j, (u, w) in enumerate(zip(units, weights)):
                acc += w
                target = speechlen * acc / sum(weights)
                nearest = min(silence, key=lambda x: abs(x - target), default=target)
                end = (
                    nearest if abs(nearest - target) < 0.48 and nearest > prev + 0.6 else target
                ) + 0.34
                if j == len(units) - 1:
                    end = speechlen + 0.61
                if len(u) > 43:
                    b = min([q.start() for q in re.finditer(" ", u)], key=lambda p: abs(p - len(u) / 2))
                    u = u[:b] + "\n" + u[b + 1 :]
                srt += 1
                subs.append(f"{srt}\n{stamp(t0+prev)} --> {stamp(t0+end)}\n{u}\n")
                prev = end
            print(
                s["num"],
                short(t0),
                round(speechlen, 2),
                s["key"],
                len(weights),
                min(k["n"] for k in s["shots"]),
            )
    print(len(seq), frames, frames / FPS, short(frames / FPS))
    json.dump(seq, open("timeline.json", "w"))
    open("chapters.txt", "w").write("\n".join(chapters) + "\n")
    open("../Flows.srt", "w").write("\n".join(subs))
