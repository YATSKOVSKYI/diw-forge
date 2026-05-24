// G-code tube shader — Blinn-Phong with specular highlight and rim term.
//
// Three-light model:
//   Key  : controlled by u.light_dir (warm, main shadow-casting light)
//   Fill : hardcoded cool-side light to soften shadows
//   Rim  : Fresnel-based silhouette brightening for depth

struct Uniforms {
    view_proj : mat4x4<f32>,
    camera_pos: vec3<f32>,
    _pad0     : f32,
    light_dir : vec3<f32>,   // world-space unit vector *toward* the key light
    _pad1     : f32,
    bg_top    : vec4<f32>,   // unused here (used by background.wgsl)
    bg_bottom : vec4<f32>,
}

@group(0) @binding(0)
var<uniform> u: Uniforms;

struct VertIn {
    @location(0) position : vec3<f32>,
    @location(1) normal   : vec3<f32>,
    @location(2) color    : vec4<f32>,
}

struct VertOut {
    @builtin(position) clip_pos  : vec4<f32>,
    @location(0)       world_pos : vec3<f32>,
    @location(1)       normal    : vec3<f32>,
    @location(2)       color     : vec4<f32>,
}

@vertex
fn vs_main(v: VertIn) -> VertOut {
    var out: VertOut;
    out.clip_pos  = u.view_proj * vec4<f32>(v.position, 1.0);
    out.world_pos = v.position;
    out.normal    = v.normal;
    out.color     = v.color;
    return out;
}

@fragment
fn fs_main(in: VertOut) -> @location(0) vec4<f32> {
    let N    = normalize(in.normal);
    let V    = normalize(u.camera_pos - in.world_pos);
    let base = in.color.rgb;

    // ── Key light (from Uniforms — upper-right-front) ──────────────────────
    let L1    = normalize(u.light_dir);
    let H1    = normalize(L1 + V);
    let diff1 = max(dot(N, L1), 0.0);
    let spec1 = pow(max(dot(H1, N), 0.0), 48.0) * 0.45;

    // ── Fill light (cool, left-back-top — softens shadows) ─────────────────
    let L2    = normalize(vec3<f32>(-0.6, 0.4, -0.5));
    let diff2 = max(dot(N, L2), 0.0) * 0.20;

    // ── Rim / Fresnel (silhouette depth cue) ───────────────────────────────
    let rim   = pow(1.0 - max(dot(V, N), 0.0), 3.0) * 0.18;

    // ── Combine ────────────────────────────────────────────────────────────
    let lit = base * (0.12 + diff1 * 0.68 + diff2)
            + vec3<f32>(spec1)   // white specular highlight
            + base * rim;        // rim tints with the surface colour

    return vec4<f32>(clamp(lit, vec3<f32>(0.0), vec3<f32>(1.0)), in.color.a);
}
