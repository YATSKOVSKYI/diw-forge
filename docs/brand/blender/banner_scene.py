"""DIW Forge banner scene for Blender 5.x (Cycles).

A real DIW woodpile — continuous U-meander filaments, layers at 0/90 degrees
overlapping like the printed part — on a smudged glass plate, with a steel
syringe nozzle depositing the last, half-finished layer.

    blender -b -P banner_scene.py -- --out render.png [--samples 512] [--res 2400 1200] [--save scene.blend]

Units: 1 Blender unit = 1 mm.
"""
import bpy, bmesh, math, sys, random
from mathutils import Vector

argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
def arg(name, default, n=1, cast=str):
    if name in argv:
        i = argv.index(name)
        vals = [cast(v) for v in argv[i + 1:i + 1 + n]]
        return vals if n > 1 else vals[0]
    return default
OUT = arg('--out', '//render.png')
SAMPLES = arg('--samples', 384, cast=int)
RES = arg('--res', [2400, 1200], n=2, cast=int)
SAVE = arg('--save', '')

random.seed(7)

# ── Scene ─────────────────────────────────────────────────────────────────────
# In a background run start from an empty file; in a live session (MCP) build a
# fresh scene "DIW Banner" next to whatever is open, without touching it.
INTERACTIVE = not bpy.app.background
if not INTERACTIVE:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
else:
    old = bpy.data.scenes.get('DIW Banner')
    if old:
        for ob in list(old.collection.all_objects):
            bpy.data.objects.remove(ob, do_unlink=True)
        bpy.data.scenes.remove(old)
    scene = bpy.data.scenes.new('DIW Banner')
    bpy.context.window.scene = scene
scene.unit_settings.system = 'METRIC'
scene.unit_settings.scale_length = 0.001
scene.unit_settings.length_unit = 'MILLIMETERS'

# ── Lattice parameters (mm) ─────────────────────────────────────────────────────
D = 0.50          # filament diameter
P = 1.30          # filament spacing (pitch)
HL = 0.40         # layer height → overlap δ = D − HL (20 %)
LEGS = 15         # legs per layer
LAYERS = 9
SPAN = (LEGS - 1) * P
# Flush edge fit, as DIW Forge builds it: the apex of every U-turn lands on the
# outermost filament of the crossing layer, so nothing overhangs into the air.
HALF = SPAN / 2
TOP_PARTIAL = 0.58               # share of the last layer already printed
Z0 = D / 2                       # first layer rests on the glass

def meander_points(z, along_x, partial=1.0, res=20):
    r = P / 2
    pts = []
    for i in range(LEGS):
        c = -SPAN / 2 + i * P
        a, b = (-HALF + r, HALF - r) if i % 2 == 0 else (HALF - r, -HALF + r)
        if i == 0:
            a = -HALF
        if i == LEGS - 1:
            b = HALF if i % 2 == 0 else -HALF
        pts += [(a, c), (b, c)]
        if i < LEGS - 1:
            sgn = 1 if i % 2 == 0 else -1
            for k in range(1, res):
                t = math.pi * k / res
                pts.append((b + sgn * r * math.sin(t), c + r - r * math.cos(t)))
    if partial < 1:
        L = [0.0]
        for p, q in zip(pts, pts[1:]):
            L.append(L[-1] + math.dist(p, q))
        stop = L[-1] * partial
        cut = [pts[0]]
        for (p, q), l0, l1 in zip(zip(pts, pts[1:]), L, L[1:]):
            if l1 <= stop:
                cut.append(q)
            else:
                t = (stop - l0) / (l1 - l0)
                cut.append((p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])))
                break
        pts = cut
    # tiny wobble: hand-printed paste is never perfectly straight
    out = []
    for u, v in pts:
        dv = 0.02 * math.sin(u * 1.7 + v)
        x, y = (u, v + dv) if along_x else (v + dv, u)
        out.append(Vector((x, y, z)))
    return out

# Bead cross-section: paste slumps a little, so the bead is slightly wider than tall.
_profile = None
def bead_profile(radius):
    global _profile
    if _profile is None:
        cu = bpy.data.curves.new('BeadProfile', 'CURVE')
        sp = cu.splines.new('POLY')
        n = 32
        sp.points.add(n - 1)
        for i, p in enumerate(sp.points):
            t = 2 * math.pi * i / n
            p.co = (radius * 1.06 * math.cos(t), radius * 0.92 * math.sin(t), 0, 1)
        sp.use_cyclic_u = True
        _profile = bpy.data.objects.new('BeadProfile', cu)
        scene.collection.objects.link(_profile)
        _profile.hide_render = True
        _profile.hide_viewport = True
    return _profile

def make_tube(name, pts, radius, mat, extra_tail=None):
    cu = bpy.data.curves.new(name, 'CURVE')
    cu.dimensions = '3D'
    cu.bevel_mode = 'OBJECT'
    cu.bevel_object = bead_profile(radius)
    cu.use_fill_caps = True
    cu.twist_mode = 'Z_UP'
    sp = cu.splines.new('POLY')
    allp = pts + (extra_tail or [])
    sp.points.add(len(allp) - 1)
    for p, co in zip(sp.points, allp):
        p.co = (co.x, co.y, co.z, 1)
    ob = bpy.data.objects.new(name, cu)
    scene.collection.objects.link(ob)
    ob.data.materials.append(mat)
    return ob

# ── Materials ─────────────────────────────────────────────────────────────────
def node_mat(name):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    out = nt.nodes.new('ShaderNodeOutputMaterial')
    return m, nt, out

def ceramic(name, glow=0.0):
    """Matte graphene/SiC composite: dark graphite, powdery micro-bump, faint sheen.
    `glow` > 0 adds patches of amber emission — current flowing in the filament."""
    m, nt, out = node_mat(name)
    bsdf = nt.nodes.new('ShaderNodeBsdfPrincipled')
    # graphite: near-black with a soft metallic lustre
    bsdf.inputs['Metallic'].default_value = 0.38
    bsdf.inputs['Roughness'].default_value = 0.46
    bsdf.inputs['Specular IOR Level'].default_value = 0.5
    bsdf.inputs['Sheen Weight'].default_value = 0.0
    bsdf.inputs['Sheen Tint'].default_value = (0.55, 0.55, 0.6, 1)
    tc = nt.nodes.new('ShaderNodeTexCoord')
    noise = nt.nodes.new('ShaderNodeTexNoise')
    noise.inputs['Scale'].default_value = 55.0
    noise.inputs['Detail'].default_value = 10.0
    nt.links.new(tc.outputs['Object'], noise.inputs['Vector'])
    bump = nt.nodes.new('ShaderNodeBump')
    bump.inputs['Strength'].default_value = 0.5
    bump.inputs['Distance'].default_value = 0.015
    nt.links.new(noise.outputs['Fac'], bump.inputs['Height'])
    nt.links.new(bump.outputs['Normal'], bsdf.inputs['Normal'])
    # subtle colour variation of the paste
    ramp = nt.nodes.new('ShaderNodeValToRGB')
    ramp.color_ramp.elements[0].color = (0.012, 0.012, 0.014, 1)
    ramp.color_ramp.elements[1].color = (0.030, 0.030, 0.033, 1)
    big = nt.nodes.new('ShaderNodeTexNoise')
    big.inputs['Scale'].default_value = 3.0
    nt.links.new(tc.outputs['Object'], big.inputs['Vector'])
    nt.links.new(big.outputs['Fac'], ramp.inputs['Fac'])
    nt.links.new(ramp.outputs['Color'], bsdf.inputs['Base Color'])
    rgh = nt.nodes.new('ShaderNodeMapRange')
    rgh.inputs['To Min'].default_value = 0.36
    rgh.inputs['To Max'].default_value = 0.62
    nt.links.new(big.outputs['Fac'], rgh.inputs['Value'])
    nt.links.new(rgh.outputs['Result'], bsdf.inputs['Roughness'])
    if glow > 0:
        # Current flowing along Y: saw-tooth pulses travel along the legs that
        # run parallel to the current; each leg carries a different share
        # (1-D noise across Y), like the current distribution in the lattice.
        sep = nt.nodes.new('ShaderNodeSeparateXYZ')
        nt.links.new(tc.outputs['Object'], sep.inputs['Vector'])
        wave = nt.nodes.new('ShaderNodeTexWave')
        wave.wave_type = 'BANDS'
        wave.bands_direction = 'Y'
        wave.wave_profile = 'SAW'
        wave.inputs['Scale'].default_value = 0.045
        wave.inputs['Distortion'].default_value = 0.6
        wave.inputs['Detail'].default_value = 0.0
        nt.links.new(tc.outputs['Object'], wave.inputs['Vector'])
        pulse = nt.nodes.new('ShaderNodeMath'); pulse.operation = 'POWER'
        pulse.inputs[1].default_value = 2.2
        nt.links.new(wave.outputs['Fac'], pulse.inputs[0])
        # per-leg share: noise sampled on (x, 0, 0)
        comb = nt.nodes.new('ShaderNodeCombineXYZ')
        nt.links.new(sep.outputs['X'], comb.inputs['X'])
        legn = nt.nodes.new('ShaderNodeTexNoise')
        legn.inputs['Scale'].default_value = 0.35
        nt.links.new(comb.outputs['Vector'], legn.inputs['Vector'])
        share = nt.nodes.new('ShaderNodeMapRange')
        share.inputs['From Min'].default_value = 0.5
        share.inputs['From Max'].default_value = 0.64
        share.inputs['To Min'].default_value = 0.0
        nt.links.new(legn.outputs['Fac'], share.inputs['Value'])
        mul = nt.nodes.new('ShaderNodeMath'); mul.operation = 'MULTIPLY'
        nt.links.new(pulse.outputs['Value'], mul.inputs[0])
        nt.links.new(share.outputs['Result'], mul.inputs[1])
        strength = nt.nodes.new('ShaderNodeMath'); strength.operation = 'MULTIPLY'
        strength.inputs[1].default_value = glow
        nt.links.new(mul.outputs['Value'], strength.inputs[0])
        bsdf.inputs['Emission Color'].default_value = (1.0, 0.42, 0.04, 1)
        nt.links.new(strength.outputs['Value'], bsdf.inputs['Emission Strength'])
    nt.links.new(bsdf.outputs['BSDF'], out.inputs['Surface'])
    return m

def glass_mat():
    """Lab glass slide: clear, but with fingerprints, dried paste smears and dust."""
    m, nt, out = node_mat('Glass')
    g = nt.nodes.new('ShaderNodeBsdfPrincipled')
    g.inputs['Base Color'].default_value = (0.93, 0.97, 0.96, 1)
    g.inputs['Transmission Weight'].default_value = 1.0
    g.inputs['IOR'].default_value = 1.52
    tc = nt.nodes.new('ShaderNodeTexCoord')
    # smudges: low-frequency noise → roughness 0.02…0.35
    smudge = nt.nodes.new('ShaderNodeTexNoise')
    smudge.inputs['Scale'].default_value = 0.09
    smudge.inputs['Detail'].default_value = 6.0
    smudge.inputs['Roughness'].default_value = 0.65
    nt.links.new(tc.outputs['Object'], smudge.inputs['Vector'])
    rr = nt.nodes.new('ShaderNodeMapRange')
    rr.inputs['From Min'].default_value = 0.55
    rr.inputs['From Max'].default_value = 0.8
    rr.inputs['To Min'].default_value = 0.015
    rr.inputs['To Max'].default_value = 0.22
    nt.links.new(smudge.outputs['Fac'], rr.inputs['Value'])
    # fingerprint whorls: fine wave rings modulating roughness locally
    wave = nt.nodes.new('ShaderNodeTexWave')
    wave.wave_type = 'RINGS'
    wave.inputs['Scale'].default_value = 0.9
    wave.inputs['Distortion'].default_value = 6.0
    wave.inputs['Detail'].default_value = 3.0
    nt.links.new(tc.outputs['Object'], wave.inputs['Vector'])
    fp_mask = nt.nodes.new('ShaderNodeTexNoise')
    fp_mask.inputs['Scale'].default_value = 0.05
    nt.links.new(tc.outputs['Object'], fp_mask.inputs['Vector'])
    fpm = nt.nodes.new('ShaderNodeMapRange')
    fpm.inputs['From Min'].default_value = 0.62
    fpm.inputs['From Max'].default_value = 0.7
    nt.links.new(fp_mask.outputs['Fac'], fpm.inputs['Value'])
    fp = nt.nodes.new('ShaderNodeMath'); fp.operation = 'MULTIPLY'
    nt.links.new(wave.outputs['Fac'], fp.inputs[0])
    nt.links.new(fpm.outputs['Result'], fp.inputs[1])
    fps = nt.nodes.new('ShaderNodeMath'); fps.operation = 'MULTIPLY'; fps.inputs[1].default_value = 0.18
    nt.links.new(fp.outputs['Value'], fps.inputs[0])
    rough = nt.nodes.new('ShaderNodeMath'); rough.operation = 'ADD'
    nt.links.new(rr.outputs['Result'], rough.inputs[0])
    nt.links.new(fps.outputs['Value'], rough.inputs[1])
    nt.links.new(rough.outputs['Value'], g.inputs['Roughness'])
    # micro scratches as bump
    scratch = nt.nodes.new('ShaderNodeTexWave')
    scratch.inputs['Scale'].default_value = 3.0
    scratch.inputs['Distortion'].default_value = 1.5
    scratch.inputs['Detail Scale'].default_value = 8.0
    nt.links.new(tc.outputs['Object'], scratch.inputs['Vector'])
    sb = nt.nodes.new('ShaderNodeBump'); sb.inputs['Strength'].default_value = 0.025
    nt.links.new(scratch.outputs['Fac'], sb.inputs['Height'])
    nt.links.new(sb.outputs['Normal'], g.inputs['Normal'])
    # dried paste specks: opaque dark grey spots mixed in
    speck = nt.nodes.new('ShaderNodeTexVoronoi')
    speck.inputs['Scale'].default_value = 1.6
    nt.links.new(tc.outputs['Object'], speck.inputs['Vector'])
    sm = nt.nodes.new('ShaderNodeMapRange')
    sm.inputs['From Min'].default_value = 0.035
    sm.inputs['From Max'].default_value = 0.02
    nt.links.new(speck.outputs['Distance'], sm.inputs['Value'])
    dirt = nt.nodes.new('ShaderNodeBsdfPrincipled')
    dirt.inputs['Base Color'].default_value = (0.04, 0.04, 0.045, 1)
    dirt.inputs['Roughness'].default_value = 0.8
    mix = nt.nodes.new('ShaderNodeMixShader')
    sm_scale = nt.nodes.new('ShaderNodeMath'); sm_scale.operation = 'MULTIPLY'; sm_scale.inputs[1].default_value = 0.85
    nt.links.new(sm.outputs['Result'], sm_scale.inputs[0])
    nt.links.new(sm_scale.outputs['Value'], mix.inputs['Fac'])
    nt.links.new(g.outputs['BSDF'], mix.inputs[1])
    nt.links.new(dirt.outputs['BSDF'], mix.inputs[2])
    nt.links.new(mix.outputs['Shader'], out.inputs['Surface'])
    return m

def metal(name, color, rough):
    m, nt, out = node_mat(name)
    b = nt.nodes.new('ShaderNodeBsdfPrincipled')
    b.inputs['Base Color'].default_value = color
    b.inputs['Metallic'].default_value = 1.0
    b.inputs['Roughness'].default_value = rough
    b.inputs['Anisotropic'].default_value = 0.6
    nt.links.new(b.outputs['BSDF'], out.inputs['Surface'])
    return m

def plastic(name, color, rough=0.25, transmission=0.0):
    m, nt, out = node_mat(name)
    b = nt.nodes.new('ShaderNodeBsdfPrincipled')
    b.inputs['Base Color'].default_value = color
    b.inputs['Roughness'].default_value = rough
    b.inputs['Transmission Weight'].default_value = transmission
    nt.links.new(b.outputs['BSDF'], out.inputs['Surface'])
    return m

M_CER = ceramic('Ceramic')
_glow_cache = {}
def current_mat(level):
    level = round(level, 1)
    if level not in _glow_cache:
        _glow_cache[level] = ceramic(f'CeramicCurrent{level}', glow=level)
    return _glow_cache[level]
M_GLASS = glass_mat()
M_STEEL = metal('Steel', (0.74, 0.74, 0.76, 1), 0.3)
M_BRASS = metal('Hub', (0.48, 0.5, 0.54, 1), 0.3)
M_BARREL = plastic('Barrel', (0.9, 0.92, 0.94, 1), rough=0.12, transmission=0.85)
M_FLOOR = plastic('Floor', (0.003, 0.003, 0.0035, 1), rough=0.38)

# ── Lattice ────────────────────────────────────────────────────────────────────
tip = None
for k in range(LAYERS):
    z = Z0 + k * HL
    last = (k == LAYERS - 1)
    pts = meander_points(z, along_x=(k % 2 == 0), partial=TOP_PARTIAL if last else 1.0)
    tail = None
    if last:
        tip = pts[-1]
        # fresh filament bends up into the nozzle orifice
        tail = [tip + Vector((0, 0, 0.12)), tip + Vector((0, 0, 0.34))]
    # legs along Y carry the current (electrodes on the ±Y faces); the
    # freshly printed top layer is not yet part of the conducting network
    carries = (k % 2 == 1) and not last
    mat = current_mat(4.2) if carries else M_CER
    make_tube(f'Layer{k + 1}', pts, D / 2, mat, tail)

# ── Glass plate ───────────────────────────────────────────────────────────────
bpy.ops.mesh.primitive_cube_add(size=1, location=(1.5, 0, -0.55))
plate = bpy.context.active_object
plate.name = 'GlassPlate'
plate.scale = (2 * HALF + 16, 2 * HALF + 11, 1.1)
bv = plate.modifiers.new('Bevel', 'BEVEL'); bv.width = 0.25; bv.segments = 4
plate.data.materials.append(M_GLASS)
bpy.ops.object.transform_apply(scale=True)

# dark studio floor below, glossy enough to catch a reflection
bpy.ops.mesh.primitive_plane_add(size=600, location=(0, 0, -1.2))  # graded to black below
floor = bpy.context.active_object; floor.name = 'Floor'
floor.data.materials.append(M_FLOOR)

# ── Nozzle: needle → conical tip → luer hub → syringe barrel ──────────────────
def lathe(name, profile, mat, location, segments=96):
    """Revolve (r, z) profile around Z."""
    me = bpy.data.meshes.new(name)
    bm = bmesh.new()
    rings = []
    for r, z in profile:
        ring = [bm.verts.new((r * math.cos(2 * math.pi * i / segments), r * math.sin(2 * math.pi * i / segments), z)) for i in range(segments)]
        rings.append(ring)
    for a, b in zip(rings, rings[1:]):
        for i in range(segments):
            j = (i + 1) % segments
            bm.faces.new((a[i], a[j], b[j], b[i]))
    bm.faces.new(list(reversed(rings[0])))
    bm.faces.new(rings[-1])
    bm.to_mesh(me); bm.free()
    for p in me.polygons:
        p.use_smooth = True
    ob = bpy.data.objects.new(name, me)
    scene.collection.objects.link(ob)
    ob.location = location
    ob.data.materials.append(mat)
    return ob

nx, ny, nz = tip.x, tip.y, tip.z + 0.30
# stainless needle (≈ 0.6 mm OD, 0.41 mm ID) with a slight chamfer at the orifice
lathe('Needle', [(0.21, 0.0), (0.27, 0.0), (0.31, 0.1), (0.31, 6.0), (0.31, 6.0)], M_STEEL, (nx, ny, nz))
lathe('NeedleBore', [(0.0, 0.0), (0.205, 0.0), (0.205, 0.4), (0.0, 0.4)], M_CER, (nx, ny, nz))
# crimped ferrule and luer hub
lathe('Ferrule', [(0.31, 5.6), (0.55, 5.7), (0.62, 6.4), (0.62, 8.6), (0.9, 9.0)], M_STEEL, (nx, ny, nz))
hub = lathe('Hub', [(0.9, 9.0), (2.3, 9.6), (2.3, 14.2), (2.75, 14.6), (2.75, 16.6), (2.4, 17.0)], M_BRASS, (nx, ny, nz), segments=6)
for p in hub.data.polygons:
    p.use_smooth = False
hub.modifiers.new('Bevel', 'BEVEL').width = 0.12
lathe('LuerCollar', [(2.4, 17.0), (3.3, 17.2), (3.3, 20.5), (2.9, 20.8)], M_STEEL, (nx, ny, nz))
# clear syringe barrel with graphite paste inside
lathe('Barrel', [(2.6, 20.8), (5.0, 22.0), (5.0, 87.0), (5.0, 87.5)], M_BARREL, (nx, ny, nz))
lathe('Paste', [(0.1, 21.2), (4.6, 22.2), (4.6, 57.0), (0.1, 57.0)], M_CER, (nx, ny, nz))
# fresh paste bead under the orifice, merging into the deposited filament
bpy.ops.mesh.primitive_uv_sphere_add(radius=D * 0.62, location=(tip.x, tip.y, tip.z + 0.08), segments=48, ring_count=24)
bead = bpy.context.active_object; bead.name = 'TipBead'
bead.scale = (1.0, 1.0, 0.8)
bpy.ops.object.shade_smooth()
bead.data.materials.append(M_CER)

# ── Lights ────────────────────────────────────────────────────────────────────
def area(name, loc, rot, size, energy, color, shape='RECTANGLE', size_y=None):
    l = bpy.data.lights.new(name, 'AREA')
    l.shape = shape; l.size = size; l.size_y = size_y or size
    l.energy = energy; l.color = color
    ob = bpy.data.objects.new(name, l); scene.collection.objects.link(ob)
    ob.location = loc; ob.rotation_euler = rot
    return ob

def aim(ob, target):
    d = Vector(target) - ob.location
    ob.rotation_euler = d.to_track_quat('-Z', 'Y').to_euler()

key = area('Key', (-30, -26, 38), (0, 0, 0), 26, 1.1e4, (1.0, 0.96, 0.9), size_y=12); aim(key, (0, 0, 0))
key.data.spread = math.radians(38)   # pool of light on the part, the floor falls off to black
rim = area('Rim', (22, 34, 30), (0, 0, 0), 30, 1.4e4, (0.75, 0.85, 1.0), size_y=4); aim(rim, (0, 0, 2))
warm = area('Warm', (26, -16, 3), (0, 0, 0), 14, 1.6e3, (1.0, 0.6, 0.2)); aim(warm, (0, 0, 1))
# big soft panel behind the part, at the mirror angle of the camera: its
# reflection in the glass is what reveals smudges and fingerprints
back = area('Back', (60, 74, 46), (0, 0, 0), 60, 5.0e3, (0.92, 0.94, 1.0), size_y=26); aim(back, (0, 0, -0.5))
strip = area('NozzleStrip', (-12, 10, 30), (0, 0, 0), 2, 2.0e3, (1, 1, 1), size_y=40); aim(strip, (nx, ny, nz + 15))

world = bpy.data.worlds.new('World'); scene.world = world
world.use_nodes = True
bg = world.node_tree.nodes['Background']
bg.inputs['Color'].default_value = (0.006, 0.0065, 0.008, 1)
bg.inputs['Strength'].default_value = 1.0

# faint atmospheric haze: catches the key light as soft beams (cinematic depth)
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, 40))
haze = bpy.context.active_object; haze.name = 'Haze'
haze.scale = (260, 260, 84)
hm, hnt, hout = node_mat('Haze')
vol = hnt.nodes.new('ShaderNodeVolumePrincipled')
vol.inputs['Density'].default_value = 0.0002
vol.inputs['Anisotropy'].default_value = 0.55
hnt.links.new(vol.outputs['Volume'], hout.inputs['Volume'])
haze.data.materials.append(hm)

# ── Camera: low 3/4 view, lattice on the right two-thirds ──────────────────────
cam_data = bpy.data.cameras.new('Camera')
CAM_LENS, CAM_DIST, CAM_AZ, CAM_EL = 85, 132.0, -124.0, 30.0
cam_data.lens = CAM_LENS
cam_data.dof.use_dof = True
cam_data.dof.aperture_fstop = 1.8
cam = bpy.data.objects.new('Camera', cam_data); scene.collection.objects.link(cam)
focus = Vector((tip.x * 0.6, tip.y * 0.6, 2.2))
az, el = math.radians(CAM_AZ), math.radians(CAM_EL)
cam.location = focus + CAM_DIST * Vector((math.cos(el) * math.cos(az), math.cos(el) * math.sin(az), math.sin(el)))
# aim left of the part along the image's horizontal, so the part sits in the right half
right = Vector((-math.sin(az), math.cos(az), 0))
aim(cam, focus - right * 11.0 + Vector((0, 0, 6.0)))
cam_data.dof.focus_distance = (cam.location - focus).length
scene.camera = cam

# ── Render settings ───────────────────────────────────────────────────────────
r = scene.render
r.engine = 'CYCLES'
r.resolution_x, r.resolution_y = RES
r.resolution_percentage = 100
r.film_transparent = False
scene.cycles.samples = SAMPLES
scene.cycles.use_denoising = True
scene.cycles.max_bounces = 16
scene.cycles.volume_bounces = 1
scene.cycles.transmission_bounces = 16
scene.view_settings.view_transform = 'AgX'
scene.view_settings.look = 'AgX - Medium High Contrast'
prefs = bpy.context.preferences.addons['cycles'].preferences
for backend in ('OPTIX', 'CUDA'):
    try:
        prefs.compute_device_type = backend
        prefs.refresh_devices()
        if any(d.type == backend for d in prefs.devices):
            for d in prefs.devices:
                d.use = d.type == backend
            scene.cycles.device = 'GPU'
            break
    except Exception:
        pass

r.filepath = OUT
r.image_settings.file_format = 'PNG'
if SAVE:
    bpy.ops.wm.save_as_mainfile(filepath=SAVE, copy=True)
if not INTERACTIVE or '--render' in argv:
    bpy.ops.render.render(write_still=True)
    print('RENDERED', OUT)
