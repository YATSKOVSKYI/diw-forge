"""DIW Forge logo generator.

The mark is a top view of a two-layer DIW woodpile: two continuous three-leg
U-meanders crossing at 90 degrees. The upper (amber) layer is cut out of the
lower (deep amber) one with a mask, so the mark works on any background.

    python logo.py        → writes the SVG files next to this script

The app icons are generated from diw-forge-icon-1024.png (rendered from
diw-forge-icon.svg) with `npx tauri icon` in tauri-app; 32x32.png comes from
the bolder diw-forge-icon-small.svg.
"""

def meander(c, p, half, horizontal, stop=None):
    """3-leg meander centred at (c, c): legs at c-p, c, c+p, each running
    from -half to +half; U-turns of radius p/2 sit outside that square."""
    r = p / 2
    legs = [c - p, c, c + p]
    pts = []
    d = []
    for i, t in enumerate(legs):
        a, b = (c - half, c + half) if i % 2 == 0 else (c + half, c - half)
        if i == 2 and stop is not None:
            b = a + (b - a) * stop
        if i == 0:
            d.append(('M', a, t))
        d.append(('L', b, t))
        if i < 2:
            # turn to the next leg: clockwise on the right, counter-clockwise on the left
            d.append(('A', b, legs[i + 1], 1 if i % 2 == 0 else 0))
    out = []
    for cmd in d:
        if cmd[0] in 'ML':
            x, y = (cmd[1], cmd[2]) if horizontal else (cmd[2], cmd[1])
            out.append(f'{cmd[0]}{x:.1f},{y:.1f}')
        else:
            x, y = (cmd[1], cmd[2]) if horizontal else (cmd[2], cmd[1])
            sweep = cmd[3] if horizontal else 1 - cmd[3]  # transpose mirrors orientation
            out.append(f'A{r:.1f},{r:.1f} 0 0 {sweep} {x:.1f},{y:.1f}')
    return ' '.join(out)


AMBER, DEEP, GRAPHITE, GRAPHITE_HI = '#F6B400', '#9A6C00', '#14161B', '#262A33'

def mark_svg(size=512, tile=True, p=100, half=150, w=30, gap=8, top=AMBER, bottom=DEEP, uid='m', scale=0.84):
    c = size / 2
    dh = meander(c, p, half, horizontal=True)
    dv = meander(c, p, half, horizontal=False)
    rc = 'fill="none" stroke-linecap="round" stroke-linejoin="round"'
    defs = (f'<mask id="{uid}-cut" maskUnits="userSpaceOnUse" x="0" y="0" width="{size}" height="{size}">'
            f'<rect width="{size}" height="{size}" fill="#fff"/>'
            f'<path d="{dh}" stroke="#000" stroke-width="{w + 2 * gap}" {rc}/></mask>')
    # Warm "forge" gradients, top-left to bottom-right, shared by both layers.
    defs += (f'<linearGradient id="{uid}-top" gradientUnits="userSpaceOnUse" x1="96" y1="96" x2="416" y2="416">'
             f'<stop offset="0" stop-color="#FFD040"/><stop offset=".55" stop-color="{top}"/><stop offset="1" stop-color="#F08C00"/></linearGradient>'
             f'<linearGradient id="{uid}-bot" gradientUnits="userSpaceOnUse" x1="96" y1="96" x2="416" y2="416">'
             f'<stop offset="0" stop-color="#B07C00"/><stop offset="1" stop-color="#7A4A00"/></linearGradient>')
    body = []
    if tile:
        defs += (f'<radialGradient id="{uid}-bg" cx="50%" cy="38%" r="75%">'
                 f'<stop offset="0" stop-color="{GRAPHITE_HI}"/><stop offset="1" stop-color="{GRAPHITE}"/></radialGradient>')
        body.append(f'<rect width="{size}" height="{size}" rx="{size * 0.225:.0f}" fill="url(#{uid}-bg)"/>')
        # hairline rim so the tile separates from dark backgrounds
        body.append(f'<rect x="4" y="4" width="{size - 8}" height="{size - 8}" rx="{size * 0.225 - 4:.0f}" fill="none" stroke="#fff" stroke-opacity=".07" stroke-width="8"/>')
    k = scale
    g = f'<g transform="translate({c * (1 - k):.1f},{c * (1 - k):.1f}) scale({k})">'
    body.append(g + f'<path d="{dv}" stroke="url(#{uid}-bot)" stroke-width="{w}" mask="url(#{uid}-cut)" {rc}/>'
                f'<path d="{dh}" stroke="url(#{uid}-top)" stroke-width="{w}" {rc}/></g>')
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" width="{size}" height="{size}">'
            f'<title>DIW Forge</title><defs>{defs}</defs>' + ''.join(body) + '</svg>')

def bare_svg(**kw):
    """Mark without the tile, cropped to the lattice (docs header, README)."""
    s = mark_svg(tile=False, scale=1.0, **kw)
    # lattice spans c ± (half + w/2) horizontally and c ± (p + p/2 + w/2)... take the full extent
    lo, hi = 256 - 150 - 50 - 20, 256 + 150 + 50 + 20
    return s.replace('viewBox="0 0 512 512"', f'viewBox="{lo} {lo} {hi - lo} {hi - lo}"')

files = {
    'diw-forge-icon.svg': mark_svg(),                       # app icon / favicon, graphite tile
    'diw-forge-mark.svg': bare_svg(uid='b'),                # transparent mark
    'diw-forge-icon-small.svg': mark_svg(w=50, gap=14, p=108, half=132, uid='s', scale=0.92),  # ≤32 px: bolder strokes
}
for name, svg in files.items():
    open(name, 'w', encoding='utf-8').write(svg)
print(' '.join(files))
