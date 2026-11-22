"""Composes the GitHub banner and social preview from the AI-generated art.

blender/render.png  — background art rendered by blender/banner_scene.py, 2:1
src/mark-400.png    — the DIW Forge mark rendered from diw-forge-mark.svg
Text is set here with Inter, never generated, so it is always crisp.

    python banner.py → banner.png (README, 2.5:1) and social-preview.png (1280×640)
"""
from PIL import Image, ImageDraw, ImageFont, ImageFilter

import os
INTER = os.path.expandvars(r'%LOCALAPPDATA%/Microsoft/Windows/Fonts/Inter-VariableFont_opsz,wght.ttf')
AMBER = (246, 180, 0)

def font(size, weight):
    f = ImageFont.truetype(INTER, size)
    try:
        f.set_variation_by_axes([min(32, max(14, size)), weight])  # opsz, wght
    except Exception:
        pass
    return f

SUBTITLE = ('Generate lattice scaffolds and predict', 'their electrical conductivity')
CHIPS = ['Lattice generation', 'Conductivity prediction', 'Exact CAD export', 'Publication figures']

def compose(W, H, crop_box, out, scale, chips=True, lift=0):
    art = Image.open(ART).convert('RGB').crop(crop_box).resize((W, H), Image.LANCZOS)
    # darken the left side smoothly so the title reads on any part of the art
    shade = Image.new('L', (W, H))
    px = shade.load()
    for x in range(W):
        t = max(0.0, 1 - x / (W * 0.62))
        a = int(215 * t ** 1.6)
        for y in range(H):
            px[x, y] = a
    dark = Image.new('RGB', (W, H), (14, 15, 19))
    img = Image.composite(dark, art, shade)
    d = ImageDraw.Draw(img)
    s = scale
    x0 = int(84 * s)
    mark = Image.open('src/mark-400.png').convert('RGBA').resize((int(92 * s), int(92 * s)), Image.LANCZOS)
    title = font(int(92 * s), 700)
    sub = font(int(30 * s), 450)
    small = font(int(21 * s), 500)
    # vertical layout centred on the image
    block_h = int(92 * s) + int(30 * s) + int(40 * s) * 2 + int(26 * s) + int(36 * s) * 2 + int(10 * s)
    if not chips:
        block_h -= int(26 * s) + int(36 * s) * 2 + int(10 * s)
    y = (H - block_h) // 2 - int(lift * s)
    img.paste(mark, (x0, y + int(4 * s)), mark)
    d.text((x0 + int(118 * s), y - int(6 * s)), 'DIW Forge', font=title, fill=(245, 246, 248))
    y += int(92 * s) + int(30 * s)
    for line in SUBTITLE:
        d.text((x0, y), line, font=sub, fill=(214, 218, 226))
        y += int(40 * s)
    y += int(26 * s)
    tags = CHIPS if chips else []
    max_x = int(W * 0.40)          # stay on the dark left side, clear of the scaffold
    tx, pad_x, h, gap = x0, int(14 * s), int(36 * s), int(10 * s)
    for t in tags:
        w = d.textlength(t, font=small) + 2 * pad_x
        if tx + w > max_x:         # wrap to a second row
            tx, y = x0, y + h + gap
        d.rounded_rectangle((tx, y, tx + w, y + h), radius=h // 2, fill=(20, 21, 26), outline=AMBER, width=max(1, int(2 * s)))
        d.text((tx + pad_x, y + int(6 * s)), t, font=small, fill=AMBER)
        tx += int(w + gap)
    if out.endswith('.jpg'):
        img.save(out, quality=90, optimize=True, progressive=True)
    else:
        img.save(out, optimize=True)
    print(out, img.size)

ART = 'blender/render.png'
ART_W, ART_H = Image.open(ART).size
# README banner 2.5:1 — crop a band out of the 2:1 art, keeping nozzle and scaffold
bh = int(ART_W / 2.5)
compose(1600, 640, (0, int(ART_H * 0.12), ART_W, int(ART_H * 0.12) + bh), 'banner.png', 1.0)
# GitHub social preview 1280×640 (2:1), full art
compose(1280, 640, (0, 0, ART_W, ART_H), 'social-preview.png', 0.86)
# App splash screen (shown while DIW Forge starts): 2× of a 960×480 window,
# title and subtitle only — status line and progress bar are live HTML on top.
compose(1920, 960, (0, 0, ART_W, ART_H), '../../tauri-app/public/splash/splash.jpg', 1.5, chips=False, lift=30)
