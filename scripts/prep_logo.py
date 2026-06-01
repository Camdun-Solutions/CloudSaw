"""One-shot logo prep: key the white background out of the source PNG,
then emit the two derived assets the app consumes:

  * src-tauri/icons/source.png   — 1024x1024 transparent, padded square
                                   (fed to `npx tauri icon` to regenerate
                                   every platform icon format)
  * src/assets/cloudsaw-logo.png — bbox-cropped transparent PNG for the
                                   in-app React <Logo> component

Keying approach: the artwork is pure red on pure white. White pixels have
high min(G,B); red pixels (including the dark-red gradient) have low
min(G,B). So we drive alpha from min(G,B) with a soft ramp, which removes
the outer white AND the white "saw cut" gap while feathering anti-aliased
edges so there's no white halo.
"""
import sys
from PIL import Image, ImageChops

SRC = sys.argv[1]
ICON_SOURCE = "src-tauri/icons/source.png"
INAPP = "src/assets/cloudsaw-logo.png"

im = Image.open(SRC).convert("RGB")
r, g, b = im.split()
mg = ImageChops.darker(g, b)  # per-pixel min(G, B)

# alpha LUT: white (high mg) -> transparent, red (low mg) -> opaque,
# linear feather across the anti-aliased boundary band.
lut = []
for v in range(256):
    if v >= 245:
        lut.append(0)
    elif v <= 200:
        lut.append(255)
    else:
        lut.append(round(255 * (245 - v) / 45))
alpha = mg.point(lut)

rgba = im.convert("RGBA")
rgba.putalpha(alpha)

bbox = alpha.getbbox()
cropped = rgba.crop(bbox)
w, h = cropped.size
print(f"keyed + cropped logo: {w}x{h} (aspect {w/h:.3f})")

# In-app logo: 600px wide, height auto, transparent.
target_w = 600
inapp = cropped.resize((target_w, round(h * target_w / w)), Image.LANCZOS)
inapp.save(INAPP)
print(f"wrote {INAPP}: {inapp.size}")

# Icon source: 1024 square, logo centered, larger dimension at 86% so the
# mark has a little breathing room inside the square (matches the prior
# padded-square source).
CAN = 1024
PAD = 0.86
scale = (CAN * PAD) / max(w, h)
nw, nh = round(w * scale), round(h * scale)
icon_logo = cropped.resize((nw, nh), Image.LANCZOS)
canvas = Image.new("RGBA", (CAN, CAN), (0, 0, 0, 0))
canvas.paste(icon_logo, ((CAN - nw) // 2, (CAN - nh) // 2), icon_logo)
canvas.save(ICON_SOURCE)
print(f"wrote {ICON_SOURCE}: {canvas.size} (logo {nw}x{nh})")
