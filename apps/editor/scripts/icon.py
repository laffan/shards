# The editor's icon: thorns around a glowing core on black. Deterministic.
import math, random, sys
from PIL import Image, ImageDraw, ImageFilter
S = 1024
rng = random.Random(7)
img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
# rounded-square plate
plate = Image.new('RGBA', (S, S), (0, 0, 0, 0))
ImageDraw.Draw(plate).rounded_rectangle((64, 64, S - 64, S - 64), radius=200, fill=(10, 9, 14, 255))
img.alpha_composite(plate)
cx = cy = S / 2
glow = Image.new('RGBA', (S, S), (0, 0, 0, 0))
g = ImageDraw.Draw(glow)
for r, a in [(250, 40), (180, 70), (120, 120), (70, 200)]:
    g.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(255, 196, 140, a))
glow = glow.filter(ImageFilter.GaussianBlur(60))
img.alpha_composite(glow)
thorns = Image.new('RGBA', (S, S), (0, 0, 0, 0))
t = ImageDraw.Draw(thorns)
for i in range(23):
    ang = i / 23 * math.tau + rng.uniform(-0.12, 0.12)
    r0 = rng.uniform(70, 120)
    r1 = rng.uniform(300, 400)
    w = rng.uniform(10, 22)
    x0, y0 = cx + math.cos(ang) * r0, cy + math.sin(ang) * r0
    x1, y1 = cx + math.cos(ang) * r1, cy + math.sin(ang) * r1
    nx, ny = -math.sin(ang) * w, math.cos(ang) * w
    shade = rng.randint(150, 235)
    t.polygon([(x0 + nx, y0 + ny), (x1, y1), (x0 - nx, y0 - ny)], fill=(shade, shade - 20, shade - 40, 255))
img.alpha_composite(thorns)
core = Image.new('RGBA', (S, S), (0, 0, 0, 0))
ImageDraw.Draw(core).ellipse((cx - 52, cy - 52, cx + 52, cy + 52), fill=(255, 240, 220, 255))
img.alpha_composite(core.filter(ImageFilter.GaussianBlur(6)))
mask = Image.new('L', (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle((64, 64, S - 64, S - 64), radius=200, fill=255)
out = Image.new('RGBA', (S, S), (0, 0, 0, 0))
out.paste(img, (0, 0), mask)
out.save(sys.argv[1])
