"""Puts the official V (BRAND_OFFICIAL) in the badge of the approved Dub icon, then writes every icon size and the installer picture.
    python make_badge.py <approved icon_1024.png> <official V png> <build dir> <public dir>"""
import sys
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont
src, vfile, out, pub = sys.argv[1:5]
Q = 4
im = Image.open(src).convert("RGBA")
cx, cy, r = 857, 857, 158                       # the badge of the approved icon
def disc(rad, soft=0):
    m = Image.new("L", (1024 * Q, 1024 * Q), 0); ImageDraw.Draw(m).ellipse([(cx - rad) * Q, (cy - rad) * Q, (cx + rad) * Q, (cy + rad) * Q], fill=255)
    return m.resize((1024, 1024), Image.LANCZOS)
ring = Image.new("RGBA", (1024, 1024)); px = ring.load()
A, B = (72, 224, 240), (150, 140, 255)
for y in range(cy - r - 2, min(1024, cy + r + 2)):
    for x in range(cx - r - 2, min(1024, cx + r + 2)):
        t = min(1, max(0, ((x - cx) + (y - cy)) / (2.8 * r) + .5)); px[x, y] = tuple(int(A[i] + (B[i] - A[i]) * t) for i in range(3)) + (255,)
im.paste(ring, (0, 0), disc(r)); im.paste(Image.new("RGBA", im.size, (9, 9, 28, 255)), (0, 0), disc(r - 15))
v = Image.open(vfile).convert("RGBA"); v = v.resize((176, round(176 * v.height / v.width)), Image.LANCZOS)
im.alpha_composite(v, (cx - v.width // 2, cy - v.height // 2 + 6))
im.save(f"{out}/icon_1024.png"); im.resize((512, 512), Image.LANCZOS).save(f"{out}/icon.png"); im.resize((256, 256), Image.LANCZOS).save(f"{out}/icon_256.png")
im.save(f"{out}/icon.ico", sizes=[(s, s) for s in (256, 128, 96, 64, 48, 40, 32, 24, 20, 16)])
im.resize((256, 256), Image.LANCZOS).save(f"{pub}/logo.png")
W, H = 656, 1256                                # 4x the 164x314 installer picture: sharp at 200%
bg = Image.new("RGB", (W, H)); d = ImageDraw.Draw(bg)
for y in range(H): k = y / H; d.line([(0, y), (W, y)], fill=tuple(int(a + (b - a) * k) for a, b in zip((38, 14, 38), (9, 10, 18))))
ic = im.resize((360, 360), Image.LANCZOS); bg.paste(ic, ((W - 360) // 2, 250), ic)
def txt(s, y, size, col, f="C:/Windows/Fonts/segoeuib.ttf"): d.text((W // 2, y), s, font=ImageFont.truetype(f, size), fill=col, anchor="mm")
txt("Vynoriq Dub", 700, 78, (255, 255, 255)); txt("Dub videos into", 790, 42, (200, 205, 218), "C:/Windows/Fonts/segoeui.ttf"); txt("another language", 842, 42, (200, 205, 218), "C:/Windows/Fonts/segoeui.ttf")
bg.resize((W // 2, H // 2), Image.LANCZOS).save(f"{out}/installerSidebar.bmp")
