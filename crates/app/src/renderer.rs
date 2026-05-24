//! wgpu render pipelines for the G-code viewer.
//!
//! # Depth-correct rendering
//!
//! egui's built-in paint callback render-pass has **no depth attachment**, so we
//! can't use wgpu's depth testing there directly.  Instead we render everything
//! in `prepare()` into our own **offscreen** color + depth texture pair, and then
//! in `paint()` blit the result to egui's render-pass with a fullscreen triangle.
//!
//! ```text
//! prepare()                           paint()
//!   ┌──────────────────────────┐        ┌──────────────────┐
//!   │  egui_encoder             │        │  egui render-pass │
//!   │  begin_render_pass        │        │  blit triangle   │
//!   │    clear (bg + depth=1)   │  ──►  │  (scissors clip  │
//!   │    draw grid  (LineList)  │        │   to 3D rect)    │
//!   │    draw tubes (TriList)   │        └──────────────────┘
//!   │  end render-pass          │
//!   └──────────────────────────┘
//! ```
//!
//! Both pipelines declare `Depth32Float` so every draw respects occlusion.

use std::mem::size_of;
use std::sync::Arc;

use bytemuck::{bytes_of, cast_slice, Pod, Zeroable};
use eframe::egui_wgpu;
use eframe::wgpu::{self, util::DeviceExt};

use mesh_gen::Vertex;

const DEPTH_FORMAT:  wgpu::TextureFormat = wgpu::TextureFormat::Depth32Float;
const MSAA_SAMPLES:  u32 = 4;

// ---------------------------------------------------------------------------
// Uniform buffer (matches shader.wgsl `Uniforms`; grid/bg shaders read a
// leading subset so they don't need the material fields)
// ---------------------------------------------------------------------------

#[repr(C)]
#[derive(Copy, Clone, Pod, Zeroable)]
pub struct Uniforms {
    pub view_proj:       [[f32; 4]; 4],  // offset   0, 64 bytes
    pub camera_pos:      [f32; 3],       // offset  64, 12 bytes
    pub _pad0:           f32,            // offset  76,  4 bytes
    pub light_dir:       [f32; 3],       // offset  80, 12 bytes
    pub _pad1:           f32,            // offset  92,  4 bytes
    pub bg_top:          [f32; 4],       // offset  96, 16 bytes — gradient top (linear)
    pub bg_bottom:       [f32; 4],       // offset 112, 16 bytes — gradient bottom (linear)
    pub material_color:  [f32; 4],       // offset 128, 16 bytes — override (a=0 → vertex color)
    pub metallic:        f32,            // offset 144,  4 bytes
    pub roughness:       f32,            // offset 148,  4 bytes
    pub _pad2:           f32,            // offset 152,  4 bytes
    pub _pad3:           f32,            // offset 156,  4 bytes
}                                        // total 160 bytes

// ---------------------------------------------------------------------------
// Shared uniform bind-group layout
// ---------------------------------------------------------------------------

fn make_uniform_bgl(device: &wgpu::Device) -> wgpu::BindGroupLayout {
    device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label:   Some("uniform_bgl"),
        entries: &[wgpu::BindGroupLayoutEntry {
            binding:    0,
            visibility: wgpu::ShaderStages::VERTEX | wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Buffer {
                ty:                 wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: false,
                min_binding_size:   None,
            },
            count: None,
        }],
    })
}

// ---------------------------------------------------------------------------
// Offscreen buffers (color + depth), recreated when the window resizes
// ---------------------------------------------------------------------------

struct Offscreen {
    // MSAA render target (drawn into)
    _ms_color_tex:  wgpu::Texture,
    ms_color_view:  wgpu::TextureView,
    // Single-sample resolve target (blitted from; also used by blit_bg)
    _res_color_tex: wgpu::Texture,
    res_color_view: wgpu::TextureView,
    // MSAA depth
    _depth_tex:     wgpu::Texture,
    depth_view:     wgpu::TextureView,
    blit_bg:        wgpu::BindGroup,
    size:           (u32, u32),
}

impl Offscreen {
    fn new(
        device:   &wgpu::Device,
        w:        u32,
        h:        u32,
        fmt:      wgpu::TextureFormat,
        blit_bgl: &wgpu::BindGroupLayout,
        sampler:  &wgpu::Sampler,
    ) -> Self {
        let ext = wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 };

        // MSAA color — draw target, not sampled
        let ms_color_tex = device.create_texture(&wgpu::TextureDescriptor {
            label:           Some("offscreen_ms_color"),
            size:            ext,
            mip_level_count: 1,
            sample_count:    MSAA_SAMPLES,
            dimension:       wgpu::TextureDimension::D2,
            format:          fmt,
            usage:           wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats:    &[],
        });
        let ms_color_view = ms_color_tex.create_view(&Default::default());

        // Resolve target — single-sample, sampled by the blit pass
        let res_color_tex = device.create_texture(&wgpu::TextureDescriptor {
            label:           Some("offscreen_res_color"),
            size:            ext,
            mip_level_count: 1,
            sample_count:    1,
            dimension:       wgpu::TextureDimension::D2,
            format:          fmt,
            usage:           wgpu::TextureUsages::RENDER_ATTACHMENT
                           | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats:    &[],
        });
        let res_color_view = res_color_tex.create_view(&Default::default());

        // MSAA depth — draw target only
        let depth_tex = device.create_texture(&wgpu::TextureDescriptor {
            label:           Some("offscreen_depth"),
            size:            ext,
            mip_level_count: 1,
            sample_count:    MSAA_SAMPLES,
            dimension:       wgpu::TextureDimension::D2,
            format:          DEPTH_FORMAT,
            usage:           wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats:    &[],
        });
        let depth_view = depth_tex.create_view(&Default::default());

        let blit_bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label:   Some("blit_bg"),
            layout:  blit_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding:  0,
                    resource: wgpu::BindingResource::TextureView(&res_color_view),
                },
                wgpu::BindGroupEntry {
                    binding:  1,
                    resource: wgpu::BindingResource::Sampler(sampler),
                },
            ],
        });

        Self {
            _ms_color_tex: ms_color_tex, ms_color_view,
            _res_color_tex: res_color_tex, res_color_view,
            _depth_tex: depth_tex, depth_view,
            blit_bg, size: (w, h),
        }
    }
}

// ---------------------------------------------------------------------------
// GcodeRenderer — tube mesh
// ---------------------------------------------------------------------------

pub struct GcodeRenderer {
    pipeline:    wgpu::RenderPipeline,
    bg_pipeline: wgpu::RenderPipeline,  // fullscreen gradient background
    vertex_buf:  wgpu::Buffer,
    index_buf:   wgpu::Buffer,
    uniform_buf: wgpu::Buffer,
    bind_group:  wgpu::BindGroup,
    index_count: u32,
    vert_cap:    u64,
    idx_cap:     u64,

    target_format: wgpu::TextureFormat,
    offscreen:     Option<Offscreen>,
    blit_pipeline: wgpu::RenderPipeline,
    blit_bgl:      wgpu::BindGroupLayout,
    blit_sampler:  wgpu::Sampler,
}

const INIT_VERT_BYTES: u64 = (1 << 20) * size_of::<Vertex>() as u64;
const INIT_IDX_BYTES:  u64 = (3 << 20) * size_of::<u32>()    as u64;

impl GcodeRenderer {
    pub fn new(device: &wgpu::Device, target_format: wgpu::TextureFormat) -> Self {
        // ── Tube mesh pipeline ─────────────────────────────────────────────

        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label:  Some("gcode_shader"),
            source: wgpu::ShaderSource::Wgsl(include_str!("shader.wgsl").into()),
        });

        let uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label:              Some("uniforms"),
            size:               size_of::<Uniforms>() as u64,
            usage:              wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let u_bgl = make_uniform_bgl(device);
        let bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label:   Some("gcode_bg"),
            layout:  &u_bgl,
            entries: &[wgpu::BindGroupEntry {
                binding:  0,
                resource: uniform_buf.as_entire_binding(),
            }],
        });

        let vertex_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label:              Some("verts"),
            size:               INIT_VERT_BYTES,
            usage:              wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let index_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label:              Some("idxs"),
            size:               INIT_IDX_BYTES,
            usage:              wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let vbl = wgpu::VertexBufferLayout {
            array_stride: size_of::<Vertex>() as u64,
            step_mode:    wgpu::VertexStepMode::Vertex,
            attributes:   &[
                wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x3, offset:  0, shader_location: 0 },
                wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x3, offset: 12, shader_location: 1 },
                wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x4, offset: 24, shader_location: 2 },
            ],
        };

        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label:                Some("gcode_pl"),
            bind_group_layouts:   &[&u_bgl],
            push_constant_ranges: &[],
        });

        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label:  Some("gcode_pipeline"),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module:              &shader,
                entry_point:         "vs_main",
                buffers:             &[vbl.clone()],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module:              &shader,
                entry_point:         "fs_main",
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format:     target_format,
                    blend:      Some(wgpu::BlendState::ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            primitive: wgpu::PrimitiveState {
                topology:  wgpu::PrimitiveTopology::TriangleList,
                cull_mode: Some(wgpu::Face::Back),
                ..Default::default()
            },
            depth_stencil: Some(wgpu::DepthStencilState {
                format:              DEPTH_FORMAT,
                depth_write_enabled: true,
                depth_compare:       wgpu::CompareFunction::Less,
                stencil:             wgpu::StencilState::default(),
                bias:                wgpu::DepthBiasState::default(),
            }),
            multisample: wgpu::MultisampleState {
                count: MSAA_SAMPLES, mask: !0, alpha_to_coverage_enabled: false,
            },
            multiview:   None,
        });

        // ── Background gradient pipeline ───────────────────────────────────
        //
        // Draws a fullscreen triangle with a top-to-bottom gradient derived
        // from bg_top / bg_bottom in the Uniforms buffer.  Drawn first in the
        // offscreen pass (before grid and tubes) so all empty pixels show the
        // gradient.  No depth write, depth compare Always — always paints all
        // pixels regardless of the depth buffer state.

        let bg_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label:  Some("bg_shader"),
            source: wgpu::ShaderSource::Wgsl(include_str!("background.wgsl").into()),
        });

        let bg_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label:  Some("bg_pipeline"),
            layout: Some(&pl),   // same layout as tube pipeline (shares Uniforms)
            vertex: wgpu::VertexState {
                module:              &bg_shader,
                entry_point:         "vs_main",
                buffers:             &[],   // fullscreen triangle, no VB
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module:              &bg_shader,
                entry_point:         "fs_main",
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format:     target_format,
                    blend:      None,  // replace — background is always solid
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            primitive: wgpu::PrimitiveState {
                topology:  wgpu::PrimitiveTopology::TriangleList,
                cull_mode: None,
                ..Default::default()
            },
            depth_stencil: Some(wgpu::DepthStencilState {
                format:              DEPTH_FORMAT,
                depth_write_enabled: false,              // don't pollute depth buffer
                depth_compare:       wgpu::CompareFunction::Always,
                stencil:             wgpu::StencilState::default(),
                bias:                wgpu::DepthBiasState::default(),
            }),
            multisample: wgpu::MultisampleState {
                count: MSAA_SAMPLES, mask: !0, alpha_to_coverage_enabled: false,
            },
            multiview:   None,
        });

        // ── Blit pipeline ──────────────────────────────────────────────────

        let blit_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label:  Some("blit_shader"),
            source: wgpu::ShaderSource::Wgsl(include_str!("blit.wgsl").into()),
        });

        let blit_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label:   Some("blit_bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding:    0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        multisampled:   false,
                        view_dimension: wgpu::TextureViewDimension::D2,
                        sample_type:    wgpu::TextureSampleType::Float { filterable: true },
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding:    1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });

        let blit_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label:                Some("blit_pl"),
            bind_group_layouts:   &[&blit_bgl],
            push_constant_ranges: &[],
        });

        let blit_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label:  Some("blit_pipeline"),
            layout: Some(&blit_pl),
            vertex: wgpu::VertexState {
                module:              &blit_shader,
                entry_point:         "vs_main",
                buffers:             &[],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module:              &blit_shader,
                entry_point:         "fs_main",
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format:     target_format,
                    blend:      None,   // replace — no compositing needed
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            primitive: wgpu::PrimitiveState {
                topology:  wgpu::PrimitiveTopology::TriangleList,
                cull_mode: None,
                ..Default::default()
            },
            depth_stencil: None,  // egui's render pass has no depth
            multisample:   wgpu::MultisampleState::default(),
            multiview:     None,
        });

        let blit_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label:             Some("blit_sampler"),
            address_mode_u:    wgpu::AddressMode::ClampToEdge,
            address_mode_v:    wgpu::AddressMode::ClampToEdge,
            mag_filter:        wgpu::FilterMode::Linear,  // bilinear — no jaggies on blit
            min_filter:        wgpu::FilterMode::Linear,
            ..Default::default()
        });

        Self {
            pipeline, bg_pipeline, vertex_buf, index_buf, uniform_buf, bind_group,
            index_count: 0, vert_cap: INIT_VERT_BYTES, idx_cap: INIT_IDX_BYTES,
            target_format,
            offscreen: None,
            blit_pipeline, blit_bgl, blit_sampler,
        }
    }

    pub fn upload_uniforms(&self, queue: &wgpu::Queue, u: &Uniforms) {
        queue.write_buffer(&self.uniform_buf, 0, bytes_of(u));
    }

    pub fn upload_mesh(
        &mut self,
        device: &wgpu::Device,
        queue:  &wgpu::Queue,
        verts:  &[Vertex],
        idxs:   &[u32],
    ) {
        let vb = cast_slice::<Vertex, u8>(verts);
        if vb.len() as u64 > self.vert_cap {
            self.vert_cap = (vb.len() as u64).next_power_of_two();
            self.vertex_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label:              Some("verts"),
                size:               self.vert_cap,
                usage:              wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
        }
        let ib = cast_slice::<u32, u8>(idxs);
        if ib.len() as u64 > self.idx_cap {
            self.idx_cap = (ib.len() as u64).next_power_of_two();
            self.index_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label:              Some("idxs"),
                size:               self.idx_cap,
                usage:              wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
        }
        if !verts.is_empty() { queue.write_buffer(&self.vertex_buf, 0, vb); }
        if !idxs.is_empty()  { queue.write_buffer(&self.index_buf,  0, ib); }
        self.index_count = idxs.len() as u32;
    }

    /// Ensure offscreen textures exist and match `(w, h)`.
    pub fn ensure_offscreen(&mut self, device: &wgpu::Device, w: u32, h: u32) {
        if self.offscreen.as_ref().map(|o| o.size) == Some((w, h)) { return; }
        self.offscreen = Some(Offscreen::new(
            device, w, h, self.target_format, &self.blit_bgl, &self.blit_sampler,
        ));
    }

    /// Draw the fullscreen gradient background quad (call before grid/mesh).
    pub fn paint_background<'a>(&'a self, rp: &mut wgpu::RenderPass<'a>) {
        rp.set_pipeline(&self.bg_pipeline);
        rp.set_bind_group(0, &self.bind_group, &[]);
        rp.draw(0..3, 0..1);
    }

    /// Draw the tube mesh into `rp` (must have a depth attachment).
    pub fn paint_mesh<'a>(&'a self, rp: &mut wgpu::RenderPass<'a>) {
        if self.index_count == 0 { return; }
        rp.set_pipeline(&self.pipeline);
        rp.set_bind_group(0, &self.bind_group, &[]);
        rp.set_vertex_buffer(0, self.vertex_buf.slice(..));
        rp.set_index_buffer(self.index_buf.slice(..), wgpu::IndexFormat::Uint32);
        rp.draw_indexed(0..self.index_count, 0, 0..1);
    }

    /// Blit the offscreen color texture to egui's render pass (no depth attachment).
    pub fn blit<'a>(&'a self, rp: &mut wgpu::RenderPass<'a>) {
        let Some(ref off) = self.offscreen else { return; };
        rp.set_pipeline(&self.blit_pipeline);
        rp.set_bind_group(0, &off.blit_bg, &[]);
        rp.draw(0..3, 0..1);
    }

    /// Returns (msaa_color, resolve_color, depth) views for the offscreen pass.
    pub fn offscreen_views(&self) -> Option<(&wgpu::TextureView, &wgpu::TextureView, &wgpu::TextureView)> {
        self.offscreen.as_ref().map(|o| (&o.ms_color_view, &o.res_color_view, &o.depth_view))
    }
}

// ---------------------------------------------------------------------------
// GridRenderer — XZ-plane grid
// ---------------------------------------------------------------------------

pub struct GridRenderer {
    pipeline:    wgpu::RenderPipeline,
    vertex_buf:  wgpu::Buffer,
    uniform_buf: wgpu::Buffer,
    bind_group:  wgpu::BindGroup,
    vert_count:  u32,
}

#[repr(C)]
#[derive(Copy, Clone, Pod, Zeroable)]
struct GridVertex {
    position: [f32; 3],
}

impl GridRenderer {
    pub fn new(
        device:        &wgpu::Device,
        target_format: wgpu::TextureFormat,
        spacing:       f32,
        half:          i32,
    ) -> Self {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label:  Some("grid_shader"),
            source: wgpu::ShaderSource::Wgsl(include_str!("grid.wgsl").into()),
        });

        let uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label:              Some("grid_uniforms"),
            size:               size_of::<Uniforms>() as u64,
            usage:              wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let bgl = make_uniform_bgl(device);
        let bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label:   Some("grid_bg"),
            layout:  &bgl,
            entries: &[wgpu::BindGroupEntry {
                binding:  0,
                resource: uniform_buf.as_entire_binding(),
            }],
        });

        let verts      = build_grid_lines(spacing, half);
        let vert_count = verts.len() as u32;
        let vertex_buf = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label:    Some("grid_verts"),
            contents: cast_slice::<GridVertex, u8>(&verts),
            usage:    wgpu::BufferUsages::VERTEX,
        });

        let vbl = wgpu::VertexBufferLayout {
            array_stride: size_of::<GridVertex>() as u64,
            step_mode:    wgpu::VertexStepMode::Vertex,
            attributes:   &[wgpu::VertexAttribute {
                format:          wgpu::VertexFormat::Float32x3,
                offset:          0,
                shader_location: 0,
            }],
        };

        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label:                Some("grid_pl"),
            bind_group_layouts:   &[&bgl],
            push_constant_ranges: &[],
        });

        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label:  Some("grid_pipeline"),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module:              &shader,
                entry_point:         "vs_main",
                buffers:             &[vbl],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module:              &shader,
                entry_point:         "fs_main",
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format:     target_format,
                    blend:      Some(wgpu::BlendState::ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            primitive: wgpu::PrimitiveState {
                topology:  wgpu::PrimitiveTopology::LineList,
                cull_mode: None,
                ..Default::default()
            },
            depth_stencil: Some(wgpu::DepthStencilState {
                format:              DEPTH_FORMAT,
                depth_write_enabled: false,  // lines don't occlude each other
                depth_compare:       wgpu::CompareFunction::Less,
                stencil:             wgpu::StencilState::default(),
                bias:                wgpu::DepthBiasState::default(),
            }),
            multisample: wgpu::MultisampleState {
                count: MSAA_SAMPLES, mask: !0, alpha_to_coverage_enabled: false,
            },
            multiview:   None,
        });

        Self { pipeline, vertex_buf, uniform_buf, bind_group, vert_count }
    }

    pub fn upload_uniforms(&self, queue: &wgpu::Queue, u: &Uniforms) {
        queue.write_buffer(&self.uniform_buf, 0, bytes_of(u));
    }

    pub fn paint<'a>(&'a self, rp: &mut wgpu::RenderPass<'a>) {
        if self.vert_count == 0 { return; }
        rp.set_pipeline(&self.pipeline);
        rp.set_bind_group(0, &self.bind_group, &[]);
        rp.set_vertex_buffer(0, self.vertex_buf.slice(..));
        rp.draw(0..self.vert_count, 0..1);
    }
}

fn build_grid_lines(spacing: f32, half: i32) -> Vec<GridVertex> {
    let extent = half as f32 * spacing;
    let mut v  = Vec::new();
    for i in -half..=half {
        let t = i as f32 * spacing;
        v.push(GridVertex { position: [t, 0.0, -extent] });
        v.push(GridVertex { position: [t, 0.0,  extent] });
        v.push(GridVertex { position: [-extent, 0.0, t] });
        v.push(GridVertex { position: [ extent, 0.0, t] });
    }
    v
}

// ---------------------------------------------------------------------------
// egui paint callback
// ---------------------------------------------------------------------------

pub struct ViewerCallback {
    pub uniforms:    Uniforms,
    pub new_mesh:    Option<Arc<(Vec<Vertex>, Vec<u32>)>>,
    pub show_grid:   bool,
    /// 3-D viewport in physical pixels: [x, y, width, height].
    pub viewport_px: [f32; 4],
}

impl egui_wgpu::CallbackTrait for ViewerCallback {
    fn prepare(
        &self,
        device:    &wgpu::Device,
        queue:     &wgpu::Queue,
        screen:    &egui_wgpu::ScreenDescriptor,
        encoder:   &mut wgpu::CommandEncoder,
        resources: &mut egui_wgpu::CallbackResources,
    ) -> Vec<wgpu::CommandBuffer> {
        let [sw, sh] = screen.size_in_pixels;

        // Guard: window is minimised or not yet laid out — skip everything.
        if sw == 0 || sh == 0 { return vec![]; }

        // Upload uniforms and mesh.
        {
            let r = resources.get_mut::<GcodeRenderer>().unwrap();
            r.upload_uniforms(queue, &self.uniforms);
            if let Some(ref mesh) = self.new_mesh {
                r.upload_mesh(device, queue, &mesh.0, &mesh.1);
            }
            r.ensure_offscreen(device, sw, sh);
        }
        if let Some(g) = resources.get_mut::<GridRenderer>() {
            g.upload_uniforms(queue, &self.uniforms);
        }

        // Clamp the 3D viewport to the offscreen texture bounds.
        // DPI-scaling can produce fractional pixels that round past the edge;
        // D3D12/Vulkan crash with an Access Violation if x+w > texture_width.
        // We use integer arithmetic so that vx+vw ≤ sw and vy+vh ≤ sh hold
        // exactly — f32 rounding can violate this by an epsilon even after
        // the old `min(sw_f - vx)` clamp, because (sw_f - vx) is computed in
        // f32 and may itself be rounded up by half an ULP.
        let [vx_raw, vy_raw, vw_raw, vh_raw] = self.viewport_px;
        let vx = (vx_raw.max(0.0) as u32).min(sw);
        let vy = (vy_raw.max(0.0) as u32).min(sh);
        let vw = (vw_raw.max(0.0) as u32).min(sw - vx);
        let vh = (vh_raw.max(0.0) as u32).min(sh - vy);

        // Skip draw if the viewport collapses to nothing.
        if vw == 0 || vh == 0 { return vec![]; }

        // Render 3D scene into offscreen MSAA texture with depth.
        // The render pass auto-resolves MSAA → single-sample on end.
        let r = resources.get::<GcodeRenderer>().unwrap();
        if let Some((ms_color, res_color, depth)) = r.offscreen_views() {
            let mut rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("offscreen_pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view:           ms_color,
                    resolve_target: Some(res_color),  // MSAA → single-sample
                    ops: wgpu::Operations {
                        load:  wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Discard,  // MSAA tile not needed after resolve
                    },
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: depth,
                    depth_ops: Some(wgpu::Operations {
                        load:  wgpu::LoadOp::Clear(1.0),
                        store: wgpu::StoreOp::Discard,
                    }),
                    stencil_ops: None,
                }),
                ..Default::default()
            });

            rp.set_viewport(vx as f32, vy as f32, vw as f32, vh as f32, 0.0, 1.0);

            // 1. Gradient background (fills every pixel)
            r.paint_background(&mut rp);

            // 2. Grid (semi-transparent, blends over background)
            if self.show_grid {
                if let Some(g) = resources.get::<GridRenderer>() {
                    g.paint(&mut rp);
                }
            }

            // 3. Tube mesh (PBR, MSAA, writes depth)
            r.paint_mesh(&mut rp);
        }

        vec![]
    }

    fn paint<'a>(
        &'a self,
        _info:     eframe::egui::PaintCallbackInfo,
        rp:        &mut wgpu::RenderPass<'a>,
        resources: &'a egui_wgpu::CallbackResources,
    ) {
        // Blit offscreen → egui's render pass (scissors already set to viewport)
        resources.get::<GcodeRenderer>().unwrap().blit(rp);
    }
}
