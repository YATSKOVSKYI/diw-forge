// Inverted-hull outline pass.
//
// Drawn with CullMode::Front before the main mesh so only back-faces are
// rasterised.  Each vertex is nudged outward in clip-space along its
// projected normal; the main mesh drawn afterwards covers the interior,
// leaving a thin dark border visible at every silhouette and hard edge.

struct Uniforms {
    view_proj : mat4x4<f32>,
    camera_pos: vec3<f32>,
    _pad0     : f32,
    light_dir : vec3<f32>,
    _pad1     : f32,
    bg_top    : vec4<f32>,
    bg_bottom : vec4<f32>,
}

@group(0) @binding(0)
var<uniform> u: Uniforms;

struct VertIn {
    @location(0) position: vec3<f32>,
    @location(1) normal:   vec3<f32>,
    @location(2) color:    vec4<f32>,
}

@vertex
fn vs_main(v: VertIn) -> @builtin(position) vec4<f32> {
    let clip = u.view_proj * vec4<f32>(v.position, 1.0);
    // Project the normal into clip-space (w=0 cancels translation).
    // Multiply offset by clip.w so the screen-pixel width stays roughly
    // constant regardless of zoom / distance.
    let cn     = (u.view_proj * vec4<f32>(normalize(v.normal), 0.0)).xy;
    let offset = normalize(cn) * clip.w * 0.004;
    return vec4<f32>(clip.x + offset.x, clip.y + offset.y, clip.z, clip.w);
}

@fragment
fn fs_main() -> @location(0) vec4<f32> {
    return vec4<f32>(0.06, 0.07, 0.10, 1.0);
}
