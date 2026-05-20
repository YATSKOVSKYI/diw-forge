// Blit shader — copies one texel per fragment from the offscreen color texture.
//
// A single fullscreen triangle (3 vertices, no vertex buffer) is drawn.
// The scissors set by egui's render pass clip it to the 3D viewport rect.
// UVs are derived from the fragment's pixel position so they correctly map
// into the region the 3D scene was rendered into in the offscreen texture.

@group(0) @binding(0) var tex:  texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;

struct VOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) _dummy:   f32,
}

@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> VOut {
    // Fullscreen triangle trick: covers all of NDC [-1,1] x [-1,1]
    let x = select(-1.0, 3.0, vi == 1u);
    let y = select(-1.0, 3.0, vi == 2u);
    return VOut(vec4<f32>(x, y, 0.0, 1.0), 0.0);
}

@fragment
fn fs_main(in: VOut) -> @location(0) vec4<f32> {
    // pos.xy is the fragment's pixel coordinate in the full render-target space.
    // Dividing by texture dimensions gives the correct UV regardless of where the
    // 3D viewport sits within the window.
    let dim = vec2<f32>(textureDimensions(tex));
    let uv  = in.pos.xy / dim;
    return textureSample(tex, samp, uv);
}
