//! Parameters and validation for the P-shape (U-shape) scaffold generator.

use std::fmt;
use serde::{Deserialize, Serialize};

/// Geometric and topology parameters for a P-shape scaffold.
///
/// All distances are in millimetres; rotation toggles are dimensionless.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct PShapeScaffoldParams {
    /// Overall scaffold length (X extent), mm.
    pub structure_length: f32,
    /// Overall scaffold width (Y extent), mm.
    pub structure_width: f32,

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

    /// Corner fillet radius for the two top corners of each U-shape, mm.
    /// 0 = sharp 90° corners.  Must be ≤ `u_shape_width / 2`.
    pub corner_radius: f32,

    /// Rotate odd-numbered layers by 90° in the XY-plane.
    pub alternate_layer_rotation: bool,
    /// Reverse the traversal direction of every second U-shape (within a layer
    /// and across layers) — useful to mimic real slicer infill patterns.
    pub alternate_path_direction: bool,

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

    /// Number of skirt loops printed around the scaffold perimeter before
    /// the first layer.  0 = no skirt (default).
    pub skirt_loops: u32,
    /// Gap between the scaffold boundary and the innermost skirt loop, mm.
    pub skirt_gap: f32,
}

impl Default for PShapeScaffoldParams {
    fn default() -> Self {
        Self {
            structure_length: 20.0,
            structure_width:  20.0,
            filament_diameter: 0.40,
            filament_spacing:  1.20,
            layer_spacing:     0.30,
            layer_count:       6,
            u_shape_width:     4.0,
            u_shape_length:    18.0,
            edge_offset:       0.0,
            corner_radius:     0.50,  // 0.5 mm — smooth turns by default
            alternate_layer_rotation: true,
            alternate_path_direction: false,
            fit_to_structure: true,
            extend_leg_ends:  false,
            skirt_loops: 0,
            skirt_gap:   2.0,
        }
    }
}

// ── Validation ───────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScaffoldError {
    NonPositive { field: &'static str, value: f32 },
    Negative { field: &'static str, value: f32 },
    NoLayers,
    DiameterExceedsSpacing { diameter: f32, spacing: f32 },
    UOutOfBounds {
        u_width: f32, u_length: f32,
        usable_w: f32, usable_l: f32,
    },
    CornerRadiusTooLarge { radius: f32, max_radius: f32 },
}

impl fmt::Display for ScaffoldError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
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
            Self::CornerRadiusTooLarge { radius, max_radius } =>
                write!(f, "corner_radius ({radius} mm) must be ≤ u_shape_width/2 ({max_radius} mm)"),
        }
    }
}

impl std::error::Error for ScaffoldError {}

impl PShapeScaffoldParams {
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
        nonneg("corner_radius",  self.corner_radius)?;
        nonneg("skirt_gap",      self.skirt_gap)?;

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
        let needed_fit = if self.fit_to_structure {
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
        };
        if !needed_fit {
            return Err(ScaffoldError::UOutOfBounds {
                u_width:  self.u_shape_width,
                u_length: self.u_shape_length,
                usable_w,
                usable_l,
            });
        }

        let max_r = self.u_shape_width * 0.5;
        if self.corner_radius > max_r + 1e-4 {
            return Err(ScaffoldError::CornerRadiusTooLarge {
                radius:     self.corner_radius,
                max_radius: max_r,
            });
        }

        Ok(())
    }
}
