// Grid line shader — position-only, fixed colour.

struct Uniforms {
    view_proj : mat4x4<f32>,
    camera_pos: vec3<f32>,
    _pad0     : f32,
    light_dir : vec3<f32>,
    _pad1     : f32,
    bg_top    : vec4<f32>,   // unused here
    bg_bottom : vec4<f32>,
}

@group(0) @binding(0)
var<uniform> u: Uniforms;

struct VertIn  { @location(0) position: vec3<f32> }
struct VertOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0)       alpha:    f32,
}

@vertex
fn vs_main(v: VertIn) -> VertOut {
    var out: VertOut;
    out.clip_pos = u.view_proj * vec4<f32>(v.position, 1.0);
    // Fade distant lines — compute world-space distance to camera
    let dist  = length(v.position - u.camera_pos);
    out.alpha = clamp(1.0 - dist / 800.0, 0.0, 1.0);
    return out;
}

@fragment
fn fs_main(in: VertOut) -> @location(0) vec4<f32> {
    return vec4<f32>(0.35, 0.35, 0.40, in.alpha * 0.6);
}
