"""Composes the GitHub banner, social preview and app splash from the render.

blender/render.png  — background art rendered by blender/banner_scene.py
                      and finished by blender/post.py, 2:1
src/mark-400.png    — the DIW Forge mark rendered from diw-forge-mark.svg
Text is set here with Inter, never generated, so it is always crisp. The
feature chips are frosted glass: the art behind each one is blurred and
tinted, with a light rim and a soft shadow.

    python banner.py → banner.jpg (README, 2.5:1, 3200 px wide),
                       social-preview.png (1280×640),
                       ../../tauri-app/public/splash/splash.jpg
"""
import os
from PIL import Image, ImageDraw, ImageFont, ImageFilter, ImageChops

INTER = os.path.expandvars(r'%LOCALAPPDATA%/Microsoft/Windows/Fonts/Inter-VariableFont_opsz,wght.ttf')
AMBER = (246, 180, 0)
SUBTITLE = ('Generate lattice scaffolds and predict', 'their electrical conductivity')
CHIPS = ['Lattice generation', 'Conductivity prediction', 'FEM-ready model for ANSYS',
         'Exact CAD export', 'Publication figures']

def font(size, weight):
    f = ImageFont.truetype(INTER, size)
    try:
        f.set_variation_by_axes([min(32, max(14, size)), weight])  # opsz, wght
    except Exception:
        pass
    return f

def pill_mask(w, h, inset=0.0, ss=4):
    """Antialiased pill-shaped mask (supersampled)."""
    m = Image.new('L', (w * ss, h * ss), 0)
    i = inset * ss
    ImageDraw.Draw(m).rounded_rectangle((i, i, w * ss - 1 - i, h * ss - 1 - i), radius=(h * ss - 2 * i) / 2, fill=255)
    return m.resize((w, h), Image.LANCZOS)

def glass_chip(img, x, y, w, h, s):
    """Frosted-glass pill at (x, y): blurred, tinted backdrop, light rim, shadow."""
    # soft drop shadow
    pad = int(18 * s)
    sh = Image.new('L', (w + 2 * pad, h + 2 * pad), 0)
    sh.paste(pill_mask(w, h), (pad, pad + int(4 * s)))
    sh = sh.filter(ImageFilter.GaussianBlur(7 * s)).point(lambda v: int(v * 0.55))
    img.paste((0, 0, 0), (x - pad, y - pad), sh)
    # frosted backdrop: blur what is behind, lift it and tint it slightly warm-white
    back = img.crop((x - pad, y - pad, x + w + pad, y + h + pad)).filter(ImageFilter.GaussianBlur(14 * s))
    back = back.crop((pad, pad, pad + w, pad + h))
    tint = Image.new('RGB', (w, h), (255, 250, 240))
    back = Image.blend(back, tint, 0.13)
    # vertical sheen: brighter at the top edge, like light on glass
    sheen = Image.linear_gradient('L').resize((w, h)).point(lambda v: int((255 - v) * 0.10))
    back = ImageChops.add(back, Image.merge('RGB', (sheen, sheen, sheen)))
    body = pill_mask(w, h)
    img.paste(back, (x, y), body)
    # rim: bright at the top, fading to faint at the bottom
    rim_w = max(1.0, 1.25 * s)
    ring = ImageChops.subtract(body, pill_mask(w, h, inset=rim_w))
    fade = Image.linear_gradient('L').resize((w, h)).point(lambda v: int(60 + (255 - v) * 0.62))
    img.paste((255, 255, 255), (x, y), ImageChops.multiply(ring, fade))

def compose(W, H, crop_box, out, scale, chips=True, lift=0):
    art = Image.open(ART).convert('RGB').crop(crop_box).resize((W, H), Image.LANCZOS)
    # darken the left side smoothly so the title reads on any part of the art
    row = Image.new('L', (W, 1))
    row.putdata([int(215 * max(0.0, 1 - x / (W * 0.62)) ** 1.6) for x in range(W)])
    img = Image.composite(Image.new('RGB', (W, H), (14, 15, 19)), art, row.resize((W, H)))
    d = ImageDraw.Draw(img)
    s = scale
    x0 = int(84 * s)
    mark = Image.open('src/mark-400.png').convert('RGBA').resize((int(92 * s), int(92 * s)), Image.LANCZOS)
    title = font(int(92 * s), 700)
    sub = font(int(30 * s), 450)
    small = font(int(20 * s), 520)

    # chip layout first, so the whole block can be centred vertically
    pad_l, pad_r, ch, gap, dot = int(34 * s), int(18 * s), int(42 * s), int(12 * s), int(7 * s)
    max_x = int(W * 0.445)         # stay on the dark left side, clear of the scaffold
    rows, cur, tx = [], [], x0
    for t in (CHIPS if chips else []):
        w = int(d.textlength(t, font=small)) + pad_l + pad_r
        if cur and tx + w > max_x:
            rows.append(cur); cur, tx = [], x0
        cur.append((t, tx, w)); tx += w + gap
    if cur:
        rows.append(cur)
    chips_h = len(rows) * ch + max(0, len(rows) - 1) * gap
    block_h = int(92 * s) + int(30 * s) + int(40 * s) * 2 + (int(28 * s) + chips_h if rows else 0)

    y = (H - block_h) // 2 - int(lift * s)
    img.paste(mark, (x0, y + int(4 * s)), mark)
    d.text((x0 + int(118 * s), y - int(6 * s)), 'DIW Forge', font=title, fill=(245, 246, 248))
    y += int(92 * s) + int(30 * s)
    for line in SUBTITLE:
        d.text((x0, y), line, font=sub, fill=(214, 218, 226))
        y += int(40 * s)
    y += int(28 * s)
    for r in rows:
        for t, tx, w in r:
            glass_chip(img, tx, y, w, ch, s)
            d = ImageDraw.Draw(img)
            cy = y + ch // 2
            # amber status dot with a faint glow
            cx = tx + int(18 * s)
            g = dot * 4
            glow = Image.new('L', (2 * g, 2 * g), 0)
            ImageDraw.Draw(glow).ellipse((g - dot, g - dot, g + dot, g + dot), fill=255)
            glow = glow.filter(ImageFilter.GaussianBlur(dot * 0.9)).point(lambda v: int(v * 0.7))
            img.paste(AMBER, (cx - g, cy - g), glow)
            d = ImageDraw.Draw(img)
            r_ = dot * 0.55
            d.ellipse((cx - r_, cy - r_, cx + r_, cy + r_), fill=(255, 205, 70))
            d.text((tx + pad_l, cy), t, font=small, fill=(240, 242, 246), anchor='lm')
        y += ch + gap
    if out.endswith('.jpg'):
        img.save(out, quality=93, subsampling=0, optimize=True, progressive=True)
    else:
        img.save(out, optimize=True)
    print(out, img.size)

ART = 'blender/render.png'
ART_W, ART_H = Image.open(ART).size
# README banner 2.5:1 at 2× (3200 px): a band of the 2:1 art, bottom-aligned
# so the whole lattice and the glass under it stay in frame
bh = int(ART_W / 2.5)
compose(3200, 1280, (0, ART_H - bh, ART_W, ART_H), 'banner.jpg', 2.0)
# GitHub social preview 1280×640 (2:1), full art
compose(1280, 640, (0, 0, ART_W, ART_H), 'social-preview.png', 0.86)
# App splash screen (shown while DIW Forge starts): 2× of a 960×480 window,
# title and subtitle only — status line and progress bar are live HTML on top.
compose(1920, 960, (0, 0, ART_W, ART_H), '../../tauri-app/public/splash/splash.jpg', 1.5, chips=False, lift=30)
