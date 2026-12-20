from timeline import FPS
from PIL import Image, ImageDraw, ImageFont, ImageChops, GifImagePlugin
import functools, time, json, math, subprocess, sys

seq = json.load(open("timeline.json"))


@functools.lru_cache(None)
def font(n, i=2):
    return ImageFont.truetype("/System/Library/Fonts/Avenir Next.ttc", n, index=i)


@functools.lru_cache(None)
def mono(n):
    return ImageFont.truetype("/System/Library/Fonts/Menlo.ttc", n, index=1)


def base(s, shot, j):
    pic = Image.open(shot["file"]).convert("RGB")
    im = Image.new("RGB", (1920, 1080), "#0b2822")
    d = ImageDraw.Draw(im)
    if pic.width < 1500:
        im.paste(pic, (700, 0))
        for x, y, l, t in [(94, 360, "COMPACT VIEW", "390 px"), (1330, 360, "APPEARANCE", "Dark")]:
            d.text((x, y), l, fill="#95e2bc", font=mono(24))
            d.text((x, y + 50), t, fill="#fcfaf0", font=font(64, 2))
        d.text((94, 530), "Block drawer", fill="white", font=font(34))
        d.text((1330, 530), "Tap to edit", fill="white", font=font(34))
    else:
        im.paste(pic)
    label = f"{s['num']:02} / {len(seq):02}"
    d.rounded_rectangle((28, 1006, 166, 1059), radius=9, fill="#17473a")
    d.text((97, 1033), label, font=mono(23), anchor="mm", fill="#a2f2c5")
    d.text((194, 1033), s["title"], font=font(35, 2), anchor="lm", fill="#fffdf5")
    available = 1840 - d.textlength(s["title"], font=font(35, 2)) - 194
    n = 29
    while d.textlength(s["tip"], font=font(n, 5)) > available:
        n -= 1
    d.text((1886, 1034), s["tip"], font=font(n, 5), anchor="rm", fill="#cbe4d7")
    d.rectangle((0, 984, 1920, 989), fill="#26604e")
    d.rectangle((0, 984, round(1920 * (j + 1) / len(s["shots"])), 989), fill="#72e3ae")
    return im


def location(s, shot):
    if shot["pos"] is None:
        return None
    x, y = shot["pos"]
    return (round(x * 4 / 3) + (700 if s["group"] == "mobile" else 0), round(y * 4 / 3))


@functools.lru_cache(None)
def pointer(k):
    f = 4
    im = Image.new("RGBA", (100 * f, 100 * f))
    d = ImageDraw.Draw(im)
    col = "#ffab39"

    def circle(r, color, line, w=2):
        d.ellipse(
            ((50 - r) * f, (50 - r) * f, (50 + r) * f, (50 + r) * f),
            fill=color,
            outline=line,
            width=w * f,
        )

    circle(26, "#ffa51d32", "#c55d00bb", 2)
    if k:
        circle(19 + k * 3, "#ffae4650", "#ff9124ff", 3)
    poly = [(50, 50), (56, 81), (63, 73), (71, 86), (78, 82), (70, 69), (81, 68)]
    pts = [(x * f, y * f) for x, y in poly]
    d.polygon(pts, fill="#132e29")
    d.line(pts + [pts[0]], fill="#ffffffff", width=2 * f, joint="curve")
    return im.resize((100, 100), Image.Resampling.LANCZOS)


def point(im, pos, k=0):
    if pos is None:
        return
    cursor = pointer(k)
    im.paste(cursor, (pos[0] - 50, pos[1] - 50), cursor)


def movie():
    proc = subprocess.Popen(
        [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-s",
            "1920x1080",
            "-framerate",
            str(FPS),
            "-i",
            "pipe:0",
            "-vf",
            "scale=out_color_matrix=bt709,format=yuv420p",
            "-colorspace",
            "bt709",
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
            "-c:v",
            "libx264",
            "-threads",
            "6",
            "-preset",
            "veryfast",
            "-crf",
            "15",
            "-g",
            "75",
            "-bf",
            "2",
            "-an",
            "picture.mp4",
        ],
        stdin=subprocess.PIPE,
    )
    t = time.time()
    for s in seq:
        prev = None
        for j, shot in enumerate(s["shots"]):
            im = base(s, shot, j)
            pos = location(s, shot)
            n = shot["n"]
            m = min(max(0, n - 4), 7) if prev and pos and math.dist(prev, pos) > 60 else 0
            if shot["kind"] == "drag":
                m = 0
            click = min(n, 3) if shot["kind"] in ["edit", "click"] else 0
            for frame in range(m):
                a = (frame + 1) / (m + 1)
                a = a * a * (3 - 2 * a)
                at = tuple(round(u + (v - u) * a) for u, v in zip(prev, pos))
                temp = im.copy()
                point(temp, at)
                proc.stdin.write(temp.tobytes())
            temp = im.copy()
            point(temp, pos)
            raw = temp.tobytes()
            for _ in range(n - m - click):
                proc.stdin.write(raw)
            for k in range(1, click + 1):
                temp = im.copy()
                point(temp, pos, k)
                proc.stdin.write(temp.tobytes())
            prev = pos
        print(s["num"], s["key"], round(time.time() - t), flush=True)
    proc.stdin.close()
    assert proc.wait() == 0


def gif():
    # A common palette permits lossless delta frames across the entire tour.
    pal = Image.new("RGB", (2400, 2160))
    for i, s in enumerate(seq[:64]):
        j = len(s["shots"]) // 2
        im = base(s, s["shots"][j], j)
        point(im, (700, 380), 2)
        pal.paste(im.resize((300, 270)), (i % 8 * 300, i // 8 * 270))
    pal = pal.quantize(248)
    colors = pal.getpalette()[:744] + [
        255,
        156,
        44,
        255,
        186,
        74,
        15,
        42,
        35,
        255,
        255,
        255,
        229,
        137,
        30,
        148,
        76,
        9,
        112,
        219,
        165,
        243,
        236,
        210,
    ]
    pal.putpalette(colors)

    def write(f, img, prev, dur):
        if prev is None:
            for data in GifImagePlugin.getheader(img, info={"loop": 0})[0]:
                f.write(data)
            box = (0, 0, *img.size)
        else:
            box = ImageChops.difference(
                Image.frombytes("L", img.size, prev.tobytes()),
                Image.frombytes("L", img.size, img.tobytes()),
            ).getbbox() or (0, 0, 1, 1)
        for b in GifImagePlugin.getdata(img.crop(box), offset=box[:2], duration=dur, disposal=1):
            f.write(b)

    with open("../Flows.gif", "wb") as master:
        past = None
        for s in seq:
            with open("../clips/" + s["key"] + ".gif", "wb") as clip:
                last = None
                prior = None
                for j, shot in enumerate(s["shots"]):
                    im = base(s, shot, j)
                    pos = location(s, shot)
                    bg = im.resize((1120, 630), Image.Resampling.LANCZOS).quantize(
                        palette=pal, dither=Image.Dither.NONE
                    )

                    def cursorframe(at, k=0):
                        out = bg.copy()
                        if at:
                            ox, oy = at
                            x = round(ox * 7 / 12)
                            y = round(oy * 7 / 12)
                            tile = im.crop((ox - 48, oy - 48, ox + 48, oy + 48))
                            point(tile, (48, 48), k)
                            out.paste(
                                tile.resize((56, 56), Image.Resampling.LANCZOS).quantize(
                                    palette=pal, dither=Image.Dither.NONE
                                ),
                                (x - 28, y - 28),
                            )
                        return out

                    movement = prior and pos and math.dist(prior, pos) > 90 and shot["kind"] != "drag"
                    if movement:
                        for a in [0.09, 0.34, 0.69, 0.92]:
                            at = tuple(round(u + (v - u) * a) for u, v in zip(prior, pos))
                            out = cursorframe(at)
                            write(clip, out, last, 60)
                            last = out
                            if a in [0.34, 0.92]:
                                write(master, out, past, 60)
                                past = out
                    prior = pos
                    out = cursorframe(pos, 2 if shot["kind"] in ["click", "edit"] else 0)
                    write(
                        clip,
                        out,
                        last,
                        max(230, min(2700, round(shot["n"] * 52 / 10) * 10) - (240 if movement else 0)),
                    )
                    write(
                        master,
                        out,
                        past,
                        max(170, min(1450, round(shot["n"] * 29 / 10) * 10) - (120 if movement else 0)),
                    )
                    last = past = out
                clip.write(b";")
            print(s["num"], s["key"], flush=True)
        master.write(b";")


if __name__ == "__main__":
    if sys.argv[1] == "film":
        movie()
    elif sys.argv[1] == "gif":
        gif()
