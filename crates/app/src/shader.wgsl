// PBR Cook-Torrance BRDF shader — physically-based rendering for G-code tubes.
//
// Lighting model:
//   Key light   : directional, warm (controlled by u.light_dir)
//   Fill light  : directional, cool (hardcoded left-back)
//   Hemisphere  : sky/ground ambient — smooth gradient based on normal Y
//
// Material: metallic/roughness workflow.
//   metallic = 0  → dielectric (plastic, paint) — F0 = 0.04
//   metallic = 1  → conductor (metal)           — F0 = albedo
//
// u.material_color.a > 0.5 overrides vertex colour with a solid part colour.
//
// Tone mapping: ACES filmic — HDR radiance is compressed to [0, 1] before output.

const PI: f32 = 3.14159265358979323846;

struct Uniforms {
    view_proj:      mat4x4<f32>,   // offset   0
    camera_pos:     vec3<f32>,     // offset  64
    _pad0:          f32,
    light_dir:      vec3<f32>,     // offset  80  — world-space unit vector toward key light
    _pad1:          f32,
    bg_top:         vec4<f32>,     // offset  96  — gradient (unused here)
    bg_bottom:      vec4<f32>,     // offset 112
    material_color: vec4<f32>,     // offset 128  — override colour (a=0 → use vertex)
    metallic:       f32,           // offset 144
    roughness:      f32,           // offset 148
    _pad2:          f32,
    _pad3:          f32,
}

@group(0) @binding(0)
var<uniform> u: Uniforms;

struct VertIn {
    @location(0) position: vec3<f32>,
    @location(1) normal:   vec3<f32>,
    @location(2) color:    vec4<f32>,
}

struct VertOut {
    @builtin(position) clip_pos:  vec4<f32>,
    @location(0)       world_pos: vec3<f32>,
    @location(1)       normal:    vec3<f32>,
    @location(2)       color:     vec4<f32>,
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

// ── GGX microfacet BRDF helpers ─────────────────────────────────────────────

fn D_GGX(NdotH: f32, roughness: f32) -> f32 {
    let a  = roughness * roughness;
    let a2 = a * a;
    let d  = NdotH * NdotH * (a2 - 1.0) + 1.0;
    return a2 / (PI * d * d);
}

fn G1_SchlickGGX(NdotX: f32, roughness: f32) -> f32 {
    let r = roughness + 1.0;
    let k = (r * r) / 8.0;
    return NdotX / (NdotX * (1.0 - k) + k);
}

fn G_Smith(NdotV: f32, NdotL: f32, roughness: f32) -> f32 {
    return G1_SchlickGGX(max(NdotV, 0.001), roughness)
         * G1_SchlickGGX(max(NdotL, 0.001), roughness);
}

fn F_Schlick(HdotV: f32, F0: vec3<f32>) -> vec3<f32> {
    return F0 + (1.0 - F0) * pow(clamp(1.0 - HdotV, 0.0, 1.0), 5.0);
}

// Cook-Torrance direct-light contribution for one light.
fn cook_torrance(
    N:         vec3<f32>,
    V:         vec3<f32>,
    L:         vec3<f32>,
    albedo:    vec3<f32>,
    metallic:  f32,
    roughness: f32,
    radiance:  vec3<f32>,
) -> vec3<f32> {
    let NdotL = max(dot(N, L), 0.0);
    if NdotL == 0.0 { return vec3<f32>(0.0); }

    let H     = normalize(V + L);
    let NdotV = max(dot(N, V), 0.0);
    let NdotH = max(dot(N, H), 0.0);
    let HdotV = max(dot(H, V), 0.0);

    let F0 = mix(vec3<f32>(0.04), albedo, metallic);

    let D = D_GGX(NdotH, roughness);
    let G = G_Smith(NdotV, NdotL, roughness);
    let F = F_Schlick(HdotV, F0);

    // Specular lobe
    let denom    = max(4.0 * NdotV * NdotL, 0.001);
    let specular = D * G * F / denom;

    // Diffuse (Lambert — metals have no diffuse)
    let kD      = (1.0 - F) * (1.0 - metallic);
    let diffuse = kD * albedo / PI;

    return (diffuse + specular) * radiance * NdotL;
}

// ACES filmic tone mapping (Hill 2015)
fn aces_tonemap(x: vec3<f32>) -> vec3<f32> {
    return clamp(
        (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14),
        vec3<f32>(0.0), vec3<f32>(1.0)
    );
}

// ── Fragment shader ──────────────────────────────────────────────────────────

@fragment
fn fs_main(in: VertOut) -> @location(0) vec4<f32> {
    let N = normalize(in.normal);
    let V = normalize(u.camera_pos - in.world_pos);

    // Base colour — override or per-vertex filament colour
    let albedo = select(in.color.rgb, u.material_color.rgb,
                        u.material_color.a > 0.5);

    let roughness = max(u.roughness, 0.045);  // prevent NaN in GGX at r=0

    // ── Key light (warm, upper-front, bright) ──────────────────────────────
    let L1 = normalize(u.light_dir);
    let Lo1 = cook_torrance(N, V, L1, albedo, u.metallic, roughness,
                            vec3<f32>(1.00, 0.95, 0.88) * 3.2);

    // ── Fill light (cool, left-back — lifts shadows) ───────────────────────
    let L2  = normalize(vec3<f32>(-0.55, 0.35, -0.45));
    let Lo2 = cook_torrance(N, V, L2, albedo, u.metallic, roughness,
                            vec3<f32>(0.48, 0.58, 0.80) * 0.85);

    // ── Hemisphere ambient (sky above / warm ground below) ─────────────────
    let sky_col    = vec3<f32>(0.36, 0.48, 0.65);
    let ground_col = vec3<f32>(0.28, 0.22, 0.16);
    let hemi       = mix(ground_col, sky_col, N.y * 0.5 + 0.5);

    let F0_amb     = mix(vec3<f32>(0.04), albedo, u.metallic);
    let kD_amb     = (1.0 - F0_amb) * (1.0 - u.metallic);
    let ambient    = (kD_amb * albedo * hemi + F0_amb * hemi * 0.25) * 0.45;

    // ── Combine + ACES tone-map ────────────────────────────────────────────
    let hdr = Lo1 + Lo2 + ambient;
    let ldr = aces_tonemap(hdr);

    return vec4<f32>(ldr, in.color.a);
}
