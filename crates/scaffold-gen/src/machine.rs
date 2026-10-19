//! Printer work-coordinate to controller-axis mapping.
//!
//! Toolpaths in DIW Forge always describe motion of the nozzle relative to the
//! print bed.  A machine profile is the only place where those logical X/Y/Z
//! coordinates are converted to physical controller axes.  Bed-driven axes are
//! reversed automatically because moving the bed +10 mm produces the same
//! relative motion as moving the nozzle -10 mm.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ControllerAxis {
    X,
    Y,
    Z,
}

impl ControllerAxis {
    pub fn letter(self) -> char {
        match self {
            Self::X => 'X',
            Self::Y => 'Y',
            Self::Z => 'Z',
        }
    }

    fn index(self) -> usize {
        match self {
            Self::X => 0,
            Self::Y => 1,
            Self::Z => 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MotionComponent {
    Toolhead,
    Bed,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct AxisConfig {
    /// Controller word driven by this logical work axis (X, Y, or Z).
    pub controller_axis: ControllerAxis,
    /// Physical assembly moved by that controller axis.
    pub motion: MotionComponent,
    /// Additional direction correction after automatic bed compensation.
    pub invert: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MachineProfile {
    pub name: String,
    /// Usable logical work envelope [X, Y, Z], in millimetres.
    pub bed_size: [f32; 3],
    /// Translation applied in logical work coordinates before axis mapping.
    pub work_offset: [f32; 3],
    /// Configuration for logical work axes X, Y, and Z, in that order.
    pub axes: [AxisConfig; 3],
    pub home_before_print: bool,
    pub disable_motors_after_print: bool,
    /// None preserves legacy profiles' home_before_print setting.
    #[serde(default)]
    pub start_mode: Option<PrintStartMode>,
    #[serde(default)]
    pub manual_anchor: ManualAnchor,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrintStartMode {
    ManualGap,
    ControllerPosition,
    Home,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ManualAnchor {
    #[default]
    Center,
    FirstPoint,
}

impl Default for MachineProfile {
    fn default() -> Self {
        Self {
            name: "Generic Cartesian DIW".into(),
            bed_size: [200.0, 200.0, 200.0],
            work_offset: [0.0, 0.0, 0.0],
            axes: [
                AxisConfig {
                    controller_axis: ControllerAxis::X,
                    motion: MotionComponent::Toolhead,
                    invert: false,
                },
                AxisConfig {
                    controller_axis: ControllerAxis::Y,
                    motion: MotionComponent::Toolhead,
                    invert: false,
                },
                AxisConfig {
                    controller_axis: ControllerAxis::Z,
                    motion: MotionComponent::Toolhead,
                    invert: false,
                },
            ],
            home_before_print: true,
            disable_motors_after_print: true,
            start_mode: None,
            manual_anchor: ManualAnchor::Center,
        }
    }
}

impl MachineProfile {
    pub fn print_start_mode(&self) -> PrintStartMode {
        self.start_mode.unwrap_or(if self.home_before_print {
            PrintStartMode::Home
        } else {
            PrintStartMode::ControllerPosition
        })
    }
    pub fn validate(&self) -> Result<(), String> {
        for (i, size) in self.bed_size.iter().enumerate() {
            if !size.is_finite() || *size <= 0.0 {
                return Err(format!(
                    "machine work envelope {} must be greater than zero",
                    axis_name(i)
                ));
            }
        }
        for (i, offset) in self.work_offset.iter().enumerate() {
            if !offset.is_finite() {
                return Err(format!(
                    "machine work offset {} must be finite",
                    axis_name(i)
                ));
            }
        }

        let mut used = [false; 3];
        for axis in self.axes {
            let idx = axis.controller_axis.index();
            if used[idx] {
                return Err(format!(
                    "controller axis {} is assigned more than once",
                    axis.controller_axis.letter()
                ));
            }
            used[idx] = true;
        }
        Ok(())
    }

    /// Reject a print that leaves the configured work envelope.  This check is
    /// performed before creating the output file so an invalid profile cannot
    /// silently produce dangerous machine motion.
    pub fn validate_bounds(&self, min: [f32; 3], max: [f32; 3]) -> Result<(), String> {
        self.validate()?;
        for i in 0..3 {
            let lo = min[i] + self.work_offset[i];
            let hi = max[i] + self.work_offset[i];
            if !lo.is_finite() || !hi.is_finite() || lo < -1e-4 || hi > self.bed_size[i] + 1e-4 {
                return Err(format!(
                    "toolpath exceeds {} work envelope: {:.3}..{:.3} mm, allowed 0..{:.3} mm (offset {:.3})",
                    axis_name(i), lo, hi, self.bed_size[i], self.work_offset[i]
                ));
            }
        }
        Ok(())
    }

    /// Convert one logical coordinate into its controller word and value.
    pub fn axis_word(&self, logical_axis: usize, logical_value: f32) -> (char, f32) {
        let cfg = self.axes[logical_axis];
        let work = logical_value + self.work_offset[logical_axis];
        let reversed = (cfg.motion == MotionComponent::Bed) ^ cfg.invert;
        let value = if reversed {
            self.bed_size[logical_axis] - work
        } else {
            work
        };
        (cfg.controller_axis.letter(), value)
    }

    /// Convert a complete logical point and return values ordered as controller
    /// X/Y/Z.  Useful for emitters that always write all three coordinates.
    pub fn map_point(&self, point: [f32; 3]) -> [f32; 3] {
        let mut mapped = [0.0; 3];
        for (logical, value) in point.into_iter().enumerate() {
            let cfg = self.axes[logical];
            mapped[cfg.controller_axis.index()] = self.axis_word(logical, value).1;
        }
        mapped
    }

    pub fn mapping_summary(&self, logical_axis: usize) -> String {
        let cfg = self.axes[logical_axis];
        let reversed = (cfg.motion == MotionComponent::Bed) ^ cfg.invert;
        format!(
            "{} -> {} ({}, {})",
            axis_name(logical_axis),
            cfg.controller_axis.letter(),
            match cfg.motion {
                MotionComponent::Toolhead => "toolhead",
                MotionComponent::Bed => "bed",
            },
            if reversed {
                "reversed"
            } else {
                "same direction"
            },
        )
    }
}

fn axis_name(index: usize) -> char {
    ['X', 'Y', 'Z'][index]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bed_axis_is_reversed_inside_positive_work_envelope() {
        let mut p = MachineProfile::default();
        p.bed_size = [200.0, 300.0, 100.0];
        p.axes[1].motion = MotionComponent::Bed;
        assert_eq!(p.axis_word(1, 25.0), ('Y', 275.0));
    }

    #[test]
    fn logical_axes_can_be_permuted() {
        let mut p = MachineProfile::default();
        p.axes.swap(0, 1);
        assert_eq!(p.map_point([10.0, 20.0, 30.0]), [20.0, 10.0, 30.0]);
    }

    #[test]
    fn duplicate_controller_axis_is_rejected() {
        let mut p = MachineProfile::default();
        p.axes[1].controller_axis = ControllerAxis::X;
        assert!(p
            .validate()
            .unwrap_err()
            .contains("assigned more than once"));
    }
}
