"""Finishing pass on the Cycles render: soft bloom around the amber light and
a gentle vignette.  render_raw.png → render.png"""
from PIL import Image, ImageFilter, ImageChops, ImageEnhance
import os
here = os.path.dirname(os.path.abspath(__file__))
im = Image.open(os.path.join(here, 'render_raw.png')).convert('RGB')
W, H = im.size
r, g, b = im.split()
# warm highlights: bright and clearly more red than blue
warm = ImageChops.subtract(r, b).point(lambda v: 0 if v < 70 else min(255, (v - 70) * 3))
hot = Image.merge('RGB', (warm, warm.point(lambda v: int(v * 0.55)), warm.point(lambda v: int(v * 0.12))))
bloom = ImageChops.add(hot.filter(ImageFilter.GaussianBlur(W / 260)), hot.filter(ImageFilter.GaussianBlur(W / 70)))
out = ImageChops.screen(im, ImageEnhance.Brightness(bloom).enhance(0.55))
# vignette
mask = Image.new('L', (W, H), 0)
px = mask.load()
vig = Image.radial_gradient('L').resize((W, H))          # 0 centre → 255 corners
dark = Image.new('RGB', (W, H), (4, 4, 6))
out = Image.composite(dark, out, vig.point(lambda v: int(max(0, v - 120) * 0.75)))
out.save(os.path.join(here, 'render.png'), optimize=True)
print('ok', out.size)
