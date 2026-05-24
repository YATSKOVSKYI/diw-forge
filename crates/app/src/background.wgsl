// Fullscreen gradient background.
//
// A single triangle (no vertex buffer) covers all of NDC.
// The y coordinate in NDC space is passed to the fragment shader to
// interpolate the bg_top / bg_bottom gradient colours from the uniforms.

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

struct VOut {
    @builtin(position) pos:   vec4<f32>,
    @location(0)       y_ndc: f32,
}

@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> VOut {
    // Fullscreen triangle trick: covers NDC [-1,1] x [-1,1].
    let x = select(-1.0, 3.0, vi == 1u);
    let y = select(-1.0, 3.0, vi == 2u);
    return VOut(vec4<f32>(x, y, 0.9999, 1.0), y);
}

@fragment
fn fs_main(in: VOut) -> @location(0) vec4<f32> {
    // t = 0 at the top of the screen (y_ndc = 1),
    // t = 1 at the bottom of the screen (y_ndc = -1).
    let t     = (1.0 - clamp(in.y_ndc, -1.0, 1.0)) * 0.5;
    let color = mix(u.bg_top.rgb, u.bg_bottom.rgb, t);
    return vec4<f32>(color, 1.0);
}
