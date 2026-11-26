"""Installer artwork for the Windows bundles (NSIS .exe and WiX .msi).

blender/render.png  — background art (same render as the banner)
src/mark-400.png    — the DIW Forge mark
Text is set with Inter, like banner.py.

The installers stretch their bitmaps to the control size, so each image is
drawn at 125 % of the size the installer expects at 100 % (a common laptop
scale); at 100 % and 150 % it is resampled by Windows and stays clean.

    python installer_art.py → ../../tauri-app/src-tauri/installer/
        nsis-sidebar.bmp  (welcome / finish page, 164×314 @ 1.25)
        nsis-header.bmp   (page header,           150×57  @ 1.25)
        wix-dialog.bmp    (msi welcome / exit,    493×312 @ 1.25)
        wix-banner.bmp    (msi page banner,       493×58  @ 1.25)
"""
import os
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', '..', 'tauri-app', 'src-tauri', 'installer')
INTER = os.path.expandvars(r'%LOCALAPPDATA%/Microsoft/Windows/Fonts/Inter-VariableFont_opsz,wght.ttf')
AMBER = (246, 180, 0)
INK = (24, 24, 27)
SCALE = 1.25
SS = 4  # supersampling for everything drawn here


def font(size, weight):
    f = ImageFont.truetype(INTER, size)
    try:
        f.set_variation_by_axes([min(32, max(14, size)), weight])  # opsz, wght
    except Exception:
        pass
    return f


def px(n):
    """Size at 100 % → final pixels."""
    return round(n * SCALE)


def render_art():
    return Image.open(os.path.join(HERE, 'blender', 'render.png')).convert('RGB')


def mark(size):
    return Image.open(os.path.join(HERE, 'src', 'mark-400.png')).convert('RGBA').resize((size, size), Image.LANCZOS)


def vertical_fade(w, h, stops):
    """Alpha mask from a list of (y fraction, alpha 0..255), linear between stops."""
    col = Image.new('L', (1, h))
    for y in range(h):
        t = y / max(1, h - 1)
        for (t0, a0), (t1, a1) in zip(stops, stops[1:]):
            if t0 <= t <= t1:
                a = a0 + (a1 - a0) * (t - t0) / max(1e-9, t1 - t0)
                col.putpixel((0, y), int(a))
                break
    return col.resize((w, h))


def text_centered(d, cx, y, s, f, fill):
    w = d.textlength(s, font=f)
    d.text((cx - w / 2, y), s, font=f, fill=fill)


def art_panel(w, h, cx_frac=0.62):
    """Tall crop of the render, nozzle and lattice, darkened at the top for the title."""
    art = render_art()
    W, H = art.size
    cw = round(H * w / h)
    cx = round(W * cx_frac)
    x0 = max(0, min(W - cw, cx - cw // 2))
    panel = art.crop((x0, 0, x0 + cw, H)).resize((w, h), Image.LANCZOS)
    shade = Image.new('RGB', (w, h), (10, 10, 12))
    panel.paste(shade, (0, 0), vertical_fade(w, h, [(0, 250), (0.36, 240), (0.52, 90), (0.64, 0), (1, 0)]))
    panel.paste(shade, (0, 0), vertical_fade(w, h, [(0, 0), (0.86, 0), (1, 150)]))
    return panel


def title_block(img, cx, top, unit):
    """Mark, 'DIW Forge' and the amber rule, centred at cx; unit = final px per 100 % px."""
    d = ImageDraw.Draw(img)
    m = mark(round(44 * unit))
    img.paste(m, (round(cx - m.width / 2), round(top)), m)
    y = top + m.height + 10 * unit
    text_centered(d, cx, y, 'DIW Forge', font(round(23 * unit), 700), (255, 255, 255))
    y += 34 * unit
    d.rounded_rectangle((cx - 14 * unit, y, cx + 14 * unit, y + 2.2 * unit), radius=1.1 * unit, fill=AMBER)
    y += 10 * unit
    f = font(round(10.5 * unit), 450)
    for line in ('Lattice scaffolds', 'and their conductivity'):
        text_centered(d, cx, y, line, f, (205, 205, 210))
        y += 14 * unit


def nsis_sidebar():
    w, h = px(164) * SS, px(314) * SS
    img = art_panel(w, h)
    title_block(img, w / 2, 26 * SCALE * SS, SCALE * SS)
    return img.resize((px(164), px(314)), Image.LANCZOS)


def wordmark(w, h, mark_px, text_px, align='center'):
    """White strip with the mark and 'DIW Forge' in ink."""
    img = Image.new('RGB', (w, h), (255, 255, 255))
    d = ImageDraw.Draw(img)
    f = font(text_px, 700)
    m = mark(mark_px)
    gap = round(mark_px * 0.28)
    tw = d.textlength('DIW Forge', font=f)
    total = mark_px + gap + tw
    x = (w - total) / 2 if align == 'center' else w - total - round(h * 0.30)
    img.paste(m, (round(x), round((h - mark_px) / 2)), m)
    asc, desc = f.getmetrics()
    d.text((x + mark_px + gap, (h - asc + desc * 0.35) / 2 - desc * 0.35), 'DIW Forge', font=f, fill=INK)
    return img


def nsis_header():
    s = SS
    img = wordmark(px(150) * s, px(57) * s, round(px(30) * s), round(px(17) * s))
    return img.resize((px(150), px(57)), Image.LANCZOS)


def wix_dialog():
    s = SS
    w, h = px(493) * s, px(312) * s
    img = Image.new('RGB', (w, h), (255, 255, 255))
    aw = px(164) * s
    img.paste(art_panel(aw, h), (0, 0))
    title_block(img, aw / 2, 26 * SCALE * s, SCALE * s)
    return img.resize((px(493), px(312)), Image.LANCZOS)


def wix_banner():
    s = SS
    img = wordmark(px(493) * s, px(58) * s, round(px(30) * s), round(px(17) * s), align='right')
    d = ImageDraw.Draw(img)
    d.rectangle((0, img.height - s, img.width, img.height), fill=(226, 226, 230))
    return img.resize((px(493), px(58)), Image.LANCZOS)


if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    for name, fn in [('nsis-sidebar', nsis_sidebar), ('nsis-header', nsis_header),
                     ('wix-dialog', wix_dialog), ('wix-banner', wix_banner)]:
        im = fn().convert('RGB')
        im.save(os.path.join(OUT, name + '.bmp'))
        print(name, im.size)
