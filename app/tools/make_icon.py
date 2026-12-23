"""Vynoriq Dub app icon in the vynoriq.com tool-icon family.
Tile shape (with the top notch) and the V badge are taken from an existing site icon so they match exactly;
the colour and the glyph are Dub's own (two speech bubbles + sound wave; crimson -> magenta, unused on the site).
    python make_icon.py <site_icon.webp> <out_dir>"""
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter

S = 1024
src, out = sys.argv[1], Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)
ref = Image.open(src).convert("RGBA").resize((S, S), Image.LANCZOS)

# badge = the circle at bottom right of the site icon (official V inside); find it from the alpha + darkness
k = S / 256
bx, by, br = int(213.5 * k), int(213.5 * k), int(38.5 * k)
bmask = Image.new("L", (S, S), 0)
ImageDraw.Draw(bmask).ellipse([bx - br, by - br, bx + br, by + br], fill=255)
bmask = bmask.filter(ImageFilter.GaussianBlur(1.5))

# tile shape: the site alpha without the badge circle, smoothed
alpha = ref.split()[3].point(lambda v: 255 if v > 110 else 0).filter(ImageFilter.GaussianBlur(3)).point(
    lambda v: 255 if v > 127 else 0).filter(ImageFilter.GaussianBlur(1.2))


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(len(a)))


grad = Image.new("RGBA", (S, S))
gd = ImageDraw.Draw(grad)
A, B = (255, 92, 122), (163, 38, 170)          # crimson-coral -> magenta (diagonal)
for i in range(2 * S):
    gd.line([(i, 0), (i - S, S)], fill=lerp(A, B, i / (2 * S)) + (255,), width=2)
tile = Image.new("RGBA", (S, S), (90, 215, 255, 0))
tile.putalpha(ref.split()[3])                     # soft outer glow exactly like the site icons
tile.paste(grad, (0, 0), alpha)
# glossy top light + thin light rim like the site icons
hl = Image.new("L", (S, S), 0)
ImageDraw.Draw(hl).ellipse([-300, -700, S + 100, 380], fill=70)
hl = ImageChops.multiply(hl.filter(ImageFilter.GaussianBlur(60)), alpha)
tile = Image.alpha_composite(tile, Image.merge("RGBA", [Image.new("L", (S, S), 255)] * 3 + [hl]))
rim = ImageChops.subtract(alpha, alpha.filter(ImageFilter.MinFilter(9)))
tile = Image.alpha_composite(tile, Image.merge("RGBA", [Image.new("L", (S, S), c) for c in (130, 232, 255)]
                                              + [rim.point(lambda v: v * 75 // 100)]))

# glyph: back bubble (translucent) + front bubble with a sound wave cut into it
g = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(g)
d.rounded_rectangle([430, 250, 800, 560], radius=120, fill=(255, 255, 255, 120))
d.polygon([(690, 540), (770, 650), (630, 555)], fill=(255, 255, 255, 120))
front = Image.new("L", (S, S), 0)
fd = ImageDraw.Draw(front)
fd.rounded_rectangle([180, 360, 650, 740], radius=140, fill=255)
fd.polygon([(270, 720), (210, 850), (380, 735)], fill=255)
cut = Image.new("L", (S, S), 0)
cd = ImageDraw.Draw(cut)
bars = [0.32, 0.62, 1.0, 0.74, 0.46, 0.84, 0.38]
bw, gap = 34, 26
x0 = 415 - (len(bars) * bw + (len(bars) - 1) * gap) // 2
for i, h in enumerate(bars):
    x = x0 + i * (bw + gap)
    hh = int(h * 230)
    cd.rounded_rectangle([x, 550 - hh // 2, x + bw, 550 + hh // 2], radius=bw // 2, fill=255)
front = ImageChops.subtract(front, cut)
shadow = Image.new("RGBA", (S, S), (60, 0, 50, 0))
shadow.putalpha(front.filter(ImageFilter.GaussianBlur(22)).point(lambda v: v * 55 // 100))
g = Image.alpha_composite(g, ImageChops.offset(shadow, 0, 18))
white = Image.new("RGBA", (S, S), (255, 255, 255, 255))
white.putalpha(front)
g = Image.alpha_composite(g, white)
bb = g.getbbox()
gc = g.crop(bb)
sc = 650 / max(gc.width, gc.height)
gc = gc.resize((int(gc.width * sc), int(gc.height * sc)), Image.LANCZOS)
cx, cy = int(116 * k), int(124 * k)
tile.alpha_composite(gc, (cx - gc.width // 2, cy - gc.height // 2))

# put the site's badge back on top
badge = ref.copy()
badge.putalpha(ImageChops.multiply(ref.split()[3], bmask))
tile = Image.alpha_composite(tile, badge)

tile.save(out / "icon_1024.png")
tile.resize((512, 512), Image.LANCZOS).save(out / "icon.png")
tile.resize((256, 256), Image.LANCZOS).save(out / "icon_256.png")
tile.save(out / "icon.ico", sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)])
print("ok", out)
