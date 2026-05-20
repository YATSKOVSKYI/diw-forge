// G-code tube shader — per-vertex colour, no instancing.
//
// Vertices are already in world space (built by the CPU miter-joint algorithm),
// so the vertex stage just applies the camera transform.

struct Uniforms {
    view_proj : mat4x4<f32>,
    camera_pos: vec3<f32>,
    _pad0     : f32,
    light_dir : vec3<f32>,   // world-space unit vector pointing *toward* the light
    _pad1     : f32,
}

@group(0) @binding(0)
var<uniform> u: Uniforms;

// ---- Vertex input (matches mesh_gen::Vertex layout) -------------------------

struct VertIn {
    @location(0) position : vec3<f32>,
    @location(1) normal   : vec3<f32>,
    @location(2) color    : vec4<f32>,
}

struct VertOut {
    @builtin(position) clip_pos     : vec4<f32>,
    @location(0)       world_normal : vec3<f32>,
    @location(1)       color        : vec4<f32>,
}

// ---- Vertex stage -----------------------------------------------------------

@vertex
fn vs_main(v: VertIn) -> VertOut {
    var out: VertOut;
    out.clip_pos     = u.view_proj * vec4<f32>(v.position, 1.0);
    out.world_normal = v.normal;
    out.color        = v.color;
    return out;
}

// ---- Fragment stage ---------------------------------------------------------

@fragment
fn fs_main(in: VertOut) -> @location(0) vec4<f32> {
    let n         = normalize(in.world_normal);
    let l         = normalize(u.light_dir);
    let diffuse   = max(dot(n, l), 0.0) * 0.70;
    let backlight = max(dot(-n, l), 0.0) * 0.15;  // soft fill from behind
    let intensity = 0.20 + diffuse + backlight;
    return vec4<f32>(in.color.rgb * intensity, in.color.a);
}
