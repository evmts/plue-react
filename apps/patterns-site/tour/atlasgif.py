import json, os, concurrent.futures

from PIL import Image, ImageFont, ImageDraw

os.makedirs("../patterns", exist_ok=True)
items = json.load(open("catalog.json"))


def make(ix):
    t = items[ix]
    name = t["id"]
    seq = []
    target = "../patterns/" + name + ".gif"
    for j, caption in enumerate(["Flow", "First step", "Skill preview"]):
        im = Image.new("RGB", (1120, 630), "#0e3027")
        pic = (
            Image.open(f"atlas/{name}-{j+1}.png")
            .convert("RGB")
            .resize((1120, 574), Image.Resampling.LANCZOS)
        )
        im.paste(pic, (0, 0))
        d = ImageDraw.Draw(im)
        font = lambda n, i=2: ImageFont.truetype("/System/Library/Fonts/Avenir Next.ttc", n, index=i)
        d.text((20, 603), f"{ix+1:03}   /   {len(items)}", font=font(17), fill="#a5edc3", anchor="lm")
        d.text((145, 603), t["name"], font=font(22), fill="white", anchor="lm")
        d.text((1098, 603), caption, font=font(19), fill="#f3cc89", anchor="rm")
        seq.append(im.quantize(200, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE))
    seq[0].save(
        target, save_all=True, append_images=seq[1:], loop=0, duration=[2100, 2250, 3200], optimize=False
    )


if __name__ == "__main__":
    with concurrent.futures.ThreadPoolExecutor(3) as ex:
        for i, _ in enumerate(ex.map(make, range(len(items)))):
            if i % 25 == 0:
                print(i, flush=True)
