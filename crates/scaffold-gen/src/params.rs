//! Parameters and validation for the P-shape (U-shape) scaffold generator.

use std::fmt;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScaffoldPattern {
    Orthogonal,
    Diamond,
    /// Hexagonal honeycomb — the pattern of the FEA reference structure.
    ///
    /// The wall network is a hexagonal tiling: rows of zigzag filament (four
    /// walls of every cell) joined by short straight *bonds* (the remaining
    /// two).  A hexagon lattice has degree-3 vertices, so no single pass can
    /// draw it without retracing; the reference print splits it across two
    /// layer types instead — see [`PShapeScaffoldParams::honeycomb_bond_layers`].
    Honeycomb,
}

impl Default for ScaffoldPattern {
    fn default() -> Self {
        Self::Orthogonal
    }
}

/// What to do with the tiling remainder — the gap left over when the pitch
/// doesn't divide the perpendicular extent a whole number of times.
///
/// The two orientations tile *different* axes, so unless the structure is
/// square only one of them can come out flush under a single pitch.  The
/// leftover on the other axis is what makes the side walls look ribbed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EdgeFit {
    /// Keep the pitch exactly as entered and split the remainder into equal
    /// margins at both ends.  Uniform pore size; outer legs may sit inside the
    /// structure boundary, so layers of the two orientations end flush at
    /// different offsets.
    Centred,
    /// Move each orientation's pitch to the nearest value that puts its
    /// outermost legs on the boundary — widening or tightening, whichever is
    /// the smaller departure from what was entered.  Every side comes out
    /// flush, at the cost of the two orientations no longer sharing exactly the
    /// same pitch.
    Flush,
}

impl Default for EdgeFit {
    fn default() -> Self {
        // The dimensions are entered explicitly, so filling them exactly is the
        // expected result; a structure that stops short of its own bounding box
        // on every second layer reads as a defect, not as a setting.
        Self::Flush
    }
}

/// Where the U-turns (the "П" connectors between neighbouring legs) sit.
///
/// Within one layer the turns necessarily alternate between the two ends of
/// the legs — that is what makes the path a serpentine.  What *is* a free
/// choice is the phase: which end holds the very first turn.  Flipping it
/// mirrors every turn in that layer to the opposite end.
///
/// Layers of the same orientation (every second layer when 90° alternation is
/// on) are the ones the user compares against each other, so the phase is
/// stepped per orientation family rather than per layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UTurnPhase {
    /// Let the generator pick whatever minimises inter-layer travel.  The
    /// phase then depends on where the previous layer happened to end, so
    /// same-orientation layers may mirror each other unpredictably.
    Auto,
    /// Same end on every layer of the same orientation — turns stack in a
    /// column above each other.
    Aligned,
    /// Opposite end on each next layer of the same orientation — turns
    /// interleave instead of piling up on one side.
    Mirrored,
}

impl Default for UTurnPhase {
    fn default() -> Self {
        Self::Auto
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrimSide {
    Both,
    Left,
    Right,
    BothX,
    Front,
    Back,
    All,
}

impl Default for TrimSide {
    fn default() -> Self {
        Self::Both
    }
}

fn default_diamond_angle_1() -> f32 { 45.0 }
fn default_diamond_angle_2() -> f32 { 135.0 }

fn default_honeycomb_wall_length() -> f32 { 1.0 }
fn default_honeycomb_cell_angle() -> f32 { 120.0 }
fn default_honeycomb_bond_layers() -> bool { true }

/// Which edges of the electrode plates are rounded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ElectrodeCornerMode {
    /// Round the 4 Y-parallel edges = top-left, top-right, bottom-left, bottom-right
    /// corners when the electrode is viewed from the front (XZ plane).
    /// Front/back (Y-normal) faces stay flat.
    Corners,
    /// Round all 12 edges and 8 corners (Minkowski sum with a sphere).  Soap-bar shape.
    Full,
}

impl Default for ElectrodeCornerMode {
    fn default() -> Self { Self::Corners }
}

/// Geometric and topology parameters for a P-shape scaffold.
///
/// All distances are in millimetres; rotation toggles are dimensionless.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct PShapeScaffoldParams {
    /// Overall scaffold length (X extent), mm.
    pub structure_length: f32,
    /// Overall scaffold width (Y extent), mm.
    pub structure_width: f32,

    /// Infill pattern topology: orthogonal grid vs diamond grid.
    #[serde(default)]
    pub pattern: ScaffoldPattern,

    /// Angle of the first layer filaments in the diamond pattern, in degrees.
    #[serde(default = "default_diamond_angle_1")]
    pub diamond_angle_1: f32,
    /// Angle of the second (alternate) layer filaments in the diamond pattern, in degrees.
    #[serde(default = "default_diamond_angle_2")]
    pub diamond_angle_2: f32,

    // ── Honeycomb pattern ────────────────────────────────────────────────────
    // The paper's letters, so the UI, this struct and the figure all agree:
    //
    //        ℓ  ·  α                    hₚ                      d
    //   inclined wall     opening angle at a      row pitch      wall (filament)
    //   length            zigzag vertex           (= hₚ field)   thickness
    //
    // Everything else about the cell follows:  the wall angle from the row axis
    // is  θc = 90° − α/2,  the bond (straight wall) length is  h = hₚ − ℓ·sin θc,
    // and the lattice repeats every  2·ℓ·cos θc  across the row.  A *regular*
    // hexagon is the case h = ℓ, i.e. hₚ = ℓ·(1 + sin θc) — 1.5 mm for the
    // reference structure's ℓ = 1 mm at α = 120°.

    /// Inclined honeycomb wall length ℓ, mm — the zigzag segment.
    #[serde(default = "default_honeycomb_wall_length")]
    pub honeycomb_wall_length: f32,

    /// Honeycomb cell opening angle α at a zigzag vertex, degrees.  120° is the
    /// regular hexagon; below that the cells stretch along the rows, above it
    /// they flatten.  The wall angle the figure marks as θc is 90° − α/2.
    #[serde(default = "default_honeycomb_cell_angle")]
    pub honeycomb_cell_angle: f32,

    /// Split the wall network across two alternating layer types, the way the
    /// reference structure was printed: odd layers carry the zigzag rows, even
    /// layers carry the bonds (reached by retracing one inclined wall per step,
    /// which is what makes them read as diagonal staircases).
    ///
    /// `false` puts the complete network — rows *and* bonds — in every layer,
    /// giving a true honeycomb prism at the cost of one travel move per bond.
    #[serde(default = "default_honeycomb_bond_layers")]
    pub honeycomb_bond_layers: bool,

    /// Run the zigzag rows along Y and the bonds along X — the whole pattern
    /// turned a quarter turn.  The honeycomb is anisotropic, so this is what
    /// aims its stiff (bond) axis at the electrodes.
    #[serde(default)]
    pub honeycomb_rotate_90: bool,

    /// Filament diameter (sweep cross-section), mm.
    pub filament_diameter: f32,
    /// Centre-to-centre distance between neighbouring U-shapes in one layer, mm.
    pub filament_spacing: f32,

    /// Vertical step between consecutive layers, mm.
    pub layer_spacing: f32,
    /// Number of layers (must be ≥ 1).
    pub layer_count: u32,

    /// X extent of a single U-shape (distance between its two legs), mm.
    pub u_shape_width: f32,
    /// Y extent of a single U-shape (leg length, including bridge end), mm.
    pub u_shape_length: f32,

    /// Inset from the structure edge before the first U-shape is placed, mm.
    /// Defaults to 0 — toolpaths start flush with the structure boundary.
    pub edge_offset: f32,

    /// Centre-line path radius for the two top corners of each U-shape, mm.
    /// 0 = sharp 90° path. Must be ≤ `u_shape_width / 2`.
    #[serde(default)]
    pub line_path_radius: f32,

    /// Rotate odd-numbered layers by 90° in the XY-plane.
    pub alternate_layer_rotation: bool,
    /// Reverse the traversal direction of every second U-shape (within a layer
    /// and across layers) — useful to mimic real slicer infill patterns.
    /// Also the baseline phase that [`UTurnPhase`] steps from.
    pub alternate_path_direction: bool,

    /// Which end of the legs holds each layer's U-turns.  See [`UTurnPhase`].
    #[serde(default)]
    pub u_turn_phase: UTurnPhase,

    /// How the tiling remainder is absorbed at the structure edges.
    /// See [`EdgeFit`].  Orthogonal pattern only.
    #[serde(default)]
    pub edge_fit: EdgeFit,

    /// When `true` (default), the generator ignores `u_shape_length` and
    /// instead uses the structure extent along the leg axis (per orientation).
    /// This is the right behaviour for "cube" scaffolds where filaments of
    /// one layer must reach the edge that the orthogonal layer is anchored on.
    pub fit_to_structure: bool,

    /// When `true`, push the two end-caps (start and end of each layer's
    /// serpentine polyline) outward by `filament_diameter / 2`.  This makes
    /// the round sweep caps protrude flush with the scaffold's outer face
    /// instead of being recessed by half a filament radius.
    pub extend_leg_ends: bool,

    /// When `true`, every new layer is forced to begin at the exact XY position
    /// where the previous layer ended — only Z changes between layers.  This
    /// eliminates horizontal travel moves between layers entirely, preventing
    /// the nozzle from dragging material across already-printed filaments.
    ///
    /// Requires `clean_tile = true` on both orientations; the generator will
    /// use a best-effort XY match if the pitch doesn't tile exactly.
    /// Use the "Suggest" button to guarantee a valid clean-tiling configuration.
    #[serde(default)]
    pub clean_layer_start: bool,

    /// Number of skirt loops printed around the scaffold perimeter before
    /// the first layer.  0 = no skirt (default).
    pub skirt_loops: u32,
    /// Gap between the scaffold boundary and the innermost skirt loop, mm.
    pub skirt_gap: f32,

    // ── G-code print settings ────────────────────────────────────────────────
    // These are only used by `generate_scaffold_gcode`; the geometry generator
    // ignores them.  All speeds are in mm/min (G-code F unit).

    /// XY speed for infill extrusion moves, mm/min.  Default: 360.
    pub print_speed: f32,

    /// XY speed for skirt extrusion lines, mm/min.  Default: 180.
    pub skirt_speed: f32,
    /// Rapid XY speed for non-extrusion travel moves, mm/min.  Default: 720.
    pub travel_speed: f32,
    /// Z-axis speed for layer-change lifts, mm/min.  Default: 720.
    pub z_speed: f32,
    /// First-layer speed multiplier applied to both print and skirt speeds
    /// (0.1 – 1.0).  Default: 0.5 → 50 % of normal speed on layer 1.
    pub first_layer_speed: f32,
    /// Scales every E (extrusion) value.  Increase to push more paste per mm,
    /// decrease to push less.  Typical range: 0.3 – 3.0.  Default: 1.0.
    pub extrusion_multiplier: f32,
    /// Inner diameter of the paste-feed syringe barrel (or filament diameter
    /// for FDM), mm.  Used to convert deposited volume → E-axis displacement.
    /// Default: 1.75 (standard FDM filament).  For a 10 mL syringe with
    /// ~14.5 mm inner diameter, set this to 14.5.
    pub feed_diameter: f32,

    /// Whether scaffold terminal trimming is enabled.
    #[serde(default)]
    pub trim_enabled: bool,
    /// Whether scaffold terminal trimming is applied.
    #[serde(default)]
    pub trim_applied: bool,
    /// Distance to trim from opposing ends, in mm (usually a fraction of filament diameter).
    #[serde(default)]
    pub trim_offset: f32,
    /// The applied trimming offset (if any).
    #[serde(default)]
    pub applied_trim_offset: Option<f32>,
    /// Which side(s) to trim.
    #[serde(default)]
    pub trim_side: TrimSide,
    /// Whether silver electrode plates are enabled.
    #[serde(default)]
    pub electrodes_enabled: bool,
    /// Thickness of silver plate electrodes, mm.
    #[serde(default)]
    pub electrode_thickness: f32,
    /// Corner fillet radius for the electrode plates, mm.  0 = sharp corners.
    #[serde(default)]
    pub electrode_corner_radius: f32,
    /// Corner rounding mode for electrodes.
    #[serde(default)]
    pub electrode_corner_mode: ElectrodeCornerMode,
    /// Width of silver plate electrodes along the X-axis (0 = auto-calculate).
    #[serde(default)]
    pub electrode_width: f32,
    /// Height of silver plate electrodes along the Z-axis (0 = auto-calculate).
    #[serde(default)]
    pub electrode_height: f32,
    /// Toggle to merge all layers into a single B-Rep solid object.
    #[serde(default)]
    pub fuse_layers: bool,
}

impl Default for PShapeScaffoldParams {
    fn default() -> Self {
        Self {
            structure_length: 20.0,
            structure_width:  20.0,
            pattern:          ScaffoldPattern::Orthogonal,
            diamond_angle_1:  45.0,
            diamond_angle_2:  135.0,
            // Regular hexagon, 1 mm wall — the reference structure's cell.
            honeycomb_wall_length: 1.0,
            honeycomb_cell_angle:  120.0,
            honeycomb_bond_layers: true,
            honeycomb_rotate_90:   false,
            filament_diameter: 0.40,
            filament_spacing:  1.20,
            layer_spacing:     0.30,
            layer_count:       6,
            u_shape_width:     4.0,
            u_shape_length:    18.0,
            edge_offset:       0.0,
            line_path_radius:  0.50,  // 0.5 mm — smooth path turns by default
            alternate_layer_rotation: true,
            alternate_path_direction: false,
            u_turn_phase:     UTurnPhase::Auto,
            edge_fit:         EdgeFit::Flush,
            fit_to_structure: true,
            extend_leg_ends:  false,
            clean_layer_start: false,
            skirt_loops:      0,
            skirt_gap:        2.0,
            print_speed:          360.0,
            skirt_speed:          180.0,
            travel_speed:         720.0,
            z_speed:              720.0,
            first_layer_speed:    0.5,
            extrusion_multiplier: 1.0,
            feed_diameter:        1.75,
            trim_enabled:         false,
            trim_applied:         false,
            // = filament_diameter / 2 for the default 0.40 mm filament.
            // The kernel raises this to line_path_radius automatically.
            trim_offset:          0.2,
            applied_trim_offset:  None,
            trim_side:            TrimSide::Both,
            electrodes_enabled:       false,
            electrode_thickness:      0.5,  // 0.5 mm silver plates
            electrode_corner_radius:  0.0,  // sharp by default
            electrode_corner_mode:    ElectrodeCornerMode::Corners,
            electrode_width:          0.0,
            electrode_height:         0.0,
            fuse_layers:              false,
        }
    }
}

// ── Validation ───────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScaffoldError {
    MachineProfile { message: String },
    NonPositive { field: &'static str, value: f32 },
    Negative { field: &'static str, value: f32 },
    NoLayers,
    DiameterExceedsSpacing { diameter: f32, spacing: f32 },
    UOutOfBounds {
        u_width: f32, u_length: f32,
        usable_w: f32, usable_l: f32,
    },
    LinePathRadiusTooSmall { radius: f32, min_radius: f32 },
    LinePathRadiusTooLarge { radius: f32, max_radius: f32 },
    /// α outside the range that closes a hexagon.
    HoneycombCellAngle { angle: f32 },
    /// hₚ below the zigzag's own amplitude — the next row would start before
    /// this one peaked, so there is no bond left to draw.
    HoneycombRowPitchTooSmall { pitch: f32, min_pitch: f32 },
    /// The wall is thicker than the pore it is supposed to leave open.
    HoneycombPoreClosed { diameter: f32, max_diameter: f32 },
}

impl fmt::Display for ScaffoldError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MachineProfile { message } => write!(f, "machine profile: {message}"),
            Self::NonPositive { field, value } =>
                write!(f, "{field} must be > 0 (got {value} mm)"),
            Self::Negative { field, value } =>
                write!(f, "{field} must be ≥ 0 (got {value} mm)"),
            Self::NoLayers =>
                write!(f, "layer_count must be ≥ 1"),
            Self::DiameterExceedsSpacing { diameter, spacing } =>
                write!(f, "filament_diameter ({diameter} mm) must be ≤ filament_spacing ({spacing} mm)"),
            Self::UOutOfBounds { u_width, u_length, usable_w, usable_l } =>
                write!(f, "U-shape ({u_width}×{u_length} mm) does not fit usable area ({usable_w}×{usable_l} mm)"),
            Self::LinePathRadiusTooSmall { radius, min_radius } =>
                write!(f, "line_path_radius ({radius} mm) must be > filament radius ({min_radius} mm)"),
            Self::LinePathRadiusTooLarge { radius, max_radius } =>
                write!(f, "line_path_radius ({radius} mm) must be ≤ u_shape_width/2 ({max_radius} mm)"),
            Self::HoneycombCellAngle { angle } =>
                write!(f, "honeycomb_cell_angle ({angle}°) must be between 1° and 179°"),
            Self::HoneycombRowPitchTooSmall { pitch, min_pitch } =>
                write!(f, "row pitch hₚ ({pitch} mm) must be ≥ ℓ·sin θc + d ({min_pitch} mm) \
                           so a bond of at least one filament diameter fits"),
            Self::HoneycombPoreClosed { diameter, max_diameter } =>
                write!(f, "filament_diameter ({diameter} mm) closes the honeycomb pore — \
                           must be < {max_diameter} mm for this cell"),
        }
    }
}

impl std::error::Error for ScaffoldError {}

// ── Honeycomb cell geometry ──────────────────────────────────────────────────
//
// One place derives the cell from (ℓ, α, hₚ) so the generator, the validator and
// the layout readout can never disagree about what the entered numbers mean.

impl PShapeScaffoldParams {
    /// θc — the inclined wall's angle from the row axis, degrees (figure: θ_c).
    #[inline]
    pub fn honeycomb_wall_angle(&self) -> f32 {
        90.0 - self.honeycomb_cell_angle * 0.5
    }

    /// Half the lattice repeat along a row: ℓ·cos θc, mm.  Also the horizontal
    /// run of one inclined wall, and the X step of one staircase stride.
    #[inline]
    pub fn honeycomb_half_period(&self) -> f32 {
        self.honeycomb_wall_length * self.honeycomb_wall_angle().to_radians().cos()
    }

    /// Zigzag amplitude — the rise from a valley to the next peak: ℓ·sin θc, mm.
    #[inline]
    pub fn honeycomb_amplitude(&self) -> f32 {
        self.honeycomb_wall_length * self.honeycomb_wall_angle().to_radians().sin()
    }

    /// h — the straight bond wall, mm: whatever the row pitch has left over
    /// after the zigzag has climbed.  Clamped at 0; a pitch below the amplitude
    /// is rejected by [`Self::validate`] rather than folded back here.
    #[inline]
    pub fn honeycomb_bond_length(&self) -> f32 {
        (self.filament_spacing - self.honeycomb_amplitude()).max(0.0)
    }

    /// Open area of one hexagonal pore, mm² — the cell polygon shrunk by half a
    /// wall thickness all round, which is the void the paste leaves behind.
    pub fn honeycomb_pore_area(&self) -> f32 {
        let a = self.honeycomb_half_period();
        let b = self.honeycomb_amplitude();
        let h = self.honeycomb_bond_length();
        // Cell polygon: two bonds of length h at x = ±a joined by four walls.
        // Area = rectangle(2a × h) + two triangles(2a × b / 2).
        let outer = 2.0 * a * h + 2.0 * a * b;
        // Perimeter of that hexagon; the wall eats d/2 inward all the way round.
        let perim = 2.0 * h + 4.0 * self.honeycomb_wall_length;
        (outer - perim * self.filament_diameter * 0.5).max(0.0)
    }

    /// Verify every parameter is within its admissible range.
    pub fn validate(&self) -> Result<(), ScaffoldError> {
        let pos = |field: &'static str, v: f32| -> Result<(), ScaffoldError> {
            if v <= 0.0 || !v.is_finite() {
                Err(ScaffoldError::NonPositive { field, value: v })
            } else { Ok(()) }
        };
        let nonneg = |field: &'static str, v: f32| -> Result<(), ScaffoldError> {
            if v < 0.0 || !v.is_finite() {
                Err(ScaffoldError::Negative { field, value: v })
            } else { Ok(()) }
        };

        pos("structure_length",  self.structure_length)?;
        pos("structure_width",   self.structure_width)?;
        pos("filament_diameter", self.filament_diameter)?;
        pos("filament_spacing",  self.filament_spacing)?;
        pos("layer_spacing",     self.layer_spacing)?;
        pos("u_shape_width",     self.u_shape_width)?;
        pos("u_shape_length",    self.u_shape_length)?;
        nonneg("edge_offset",    self.edge_offset)?;
        nonneg("line_path_radius", self.line_path_radius)?;
        pos("feed_diameter",      self.feed_diameter)?;
        nonneg("extrusion_multiplier", self.extrusion_multiplier)?;
        nonneg("trim_offset",          self.trim_offset)?;
        nonneg("electrode_thickness",  self.electrode_thickness)?;
        nonneg("electrode_width",      self.electrode_width)?;
        nonneg("electrode_height",     self.electrode_height)?;
        if self.first_layer_speed <= 0.0 || self.first_layer_speed > 1.0 {
            return Err(ScaffoldError::NonPositive { field: "first_layer_speed", value: self.first_layer_speed });
        }

        if self.layer_count == 0 {
            return Err(ScaffoldError::NoLayers);
        }

        if self.filament_diameter > self.filament_spacing {
            return Err(ScaffoldError::DiameterExceedsSpacing {
                diameter: self.filament_diameter,
                spacing:  self.filament_spacing,
            });
        }

        // Usable area after the edge inset is applied to both sides.
        let usable_l = self.structure_length - 2.0 * self.edge_offset;
        let usable_w = self.structure_width  - 2.0 * self.edge_offset;

        // When `fit_to_structure` is on, u_shape_length is derived per
        // orientation and is guaranteed to fit; only u_shape_width must
        // still fit perpendicular to the legs of *both* orientations
        // (when alternation is on).
        let needed_fit = match self.pattern {
            ScaffoldPattern::Orthogonal => {
                if self.fit_to_structure {
                    if self.alternate_layer_rotation {
                        self.u_shape_width <= usable_l + 1e-4
                            && self.u_shape_width <= usable_w + 1e-4
                    } else {
                        self.u_shape_width <= usable_l + 1e-4
                    }
                } else if self.alternate_layer_rotation {
                    self.u_shape_length <= usable_l + 1e-4
                        && self.u_shape_length <= usable_w + 1e-4
                        && self.u_shape_width  <= usable_l + 1e-4
                        && self.u_shape_width  <= usable_w + 1e-4
                } else {
                    self.u_shape_length <= usable_w + 1e-4
                        && self.u_shape_width  <= usable_l + 1e-4
                }
            }
            // Both fill the box by construction: the lattice is generated across
            // it and clipped, so nothing has to be checked for fit.
            ScaffoldPattern::Diamond | ScaffoldPattern::Honeycomb => true,
        };
        if !needed_fit {
            return Err(ScaffoldError::UOutOfBounds {
                u_width:  self.u_shape_width,
                u_length: self.u_shape_length,
                usable_w,
                usable_l,
            });
        }

        if self.pattern == ScaffoldPattern::Honeycomb {
            pos("honeycomb_wall_length", self.honeycomb_wall_length)?;

            // Outside (0°, 180°) the two walls of a vertex no longer open a cell:
            // at 0° they fold onto each other, at 180° they are one straight line.
            if !(1.0..=179.0).contains(&self.honeycomb_cell_angle)
                || !self.honeycomb_cell_angle.is_finite()
            {
                return Err(ScaffoldError::HoneycombCellAngle {
                    angle: self.honeycomb_cell_angle,
                });
            }

            // hₚ has to clear the zigzag's own climb, plus one diameter so the
            // bond is an actual wall rather than a blob where two rows meet.
            let min_pitch = self.honeycomb_amplitude() + self.filament_diameter;
            if self.filament_spacing < min_pitch - 1e-4 {
                return Err(ScaffoldError::HoneycombRowPitchTooSmall {
                    pitch:     self.filament_spacing,
                    min_pitch,
                });
            }

            // The pore closes when the wall thickness reaches the cell's own
            // width — across the rows (2a between the two bonds) or along them
            // (the bond plus the two zigzag climbs that bracket it).
            let max_d = (2.0 * self.honeycomb_half_period())
                .min(self.honeycomb_bond_length() + 2.0 * self.honeycomb_amplitude());
            if self.filament_diameter >= max_d {
                return Err(ScaffoldError::HoneycombPoreClosed {
                    diameter:     self.filament_diameter,
                    max_diameter: max_d,
                });
            }
        }

        if self.line_path_radius > 1e-6 {
            let min_r = self.filament_diameter * 0.5 + 0.01;
            if self.line_path_radius < min_r - 1e-4 {
                return Err(ScaffoldError::LinePathRadiusTooSmall {
                    radius:     self.line_path_radius,
                    min_radius: min_r,
                });
            }

            let max_r = self.u_shape_width * 0.5;
            if self.line_path_radius > max_r + 1e-4 {
                return Err(ScaffoldError::LinePathRadiusTooLarge {
                    radius:     self.line_path_radius,
                    max_radius: max_r,
                });
            }
        }

        Ok(())
    }
}
