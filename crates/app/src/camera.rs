use glam::{Mat4, Vec3};
use std::f32::consts::{FRAC_PI_2, FRAC_PI_4, PI};

/// Spherical-coordinate orbit camera.
///
/// All angles in radians.  Azimuth rotates around the world Y axis;
/// elevation is the angle above the horizontal plane.
pub struct Camera {
    pub target:    Vec3,
    pub azimuth:   f32,
    pub elevation: f32,
    pub distance:  f32,
    pub fov_y:     f32,
}

impl Camera {
    pub fn new(target: Vec3, distance: f32) -> Self {
        Self {
            target,
            azimuth:   0.5,
            elevation: 0.4,
            distance:  distance.max(1.0),
            fov_y:     FRAC_PI_4,
        }
    }

    pub fn eye(&self) -> Vec3 {
        let (sa, ca) = self.azimuth.sin_cos();
        let (se, ce) = self.elevation.sin_cos();
        self.target + Vec3::new(ca * ce, se, sa * ce) * self.distance
    }

    /// Combined view-projection matrix ready for the uniform buffer.
    pub fn view_proj(&self, aspect: f32) -> Mat4 {
        let view = Mat4::look_at_rh(self.eye(), self.target, Vec3::Y);
        let proj = Mat4::perspective_rh(self.fov_y, aspect, 0.1, 1_000_000.0);
        proj * view
    }

    /// Drag to orbit (pixel deltas → angle change).
    pub fn orbit(&mut self, dx: f32, dy: f32) {
        const SPEED: f32 = 0.007;
        self.azimuth   += dx * SPEED;
        self.elevation  = (self.elevation - dy * SPEED)
            .clamp(-FRAC_PI_2 + 0.05, FRAC_PI_2 - 0.05);
    }

    /// Scroll-wheel zoom (positive delta = zoom in).
    pub fn zoom(&mut self, delta: f32) {
        self.distance = (self.distance * (1.0 - delta * 0.12)).clamp(0.5, 1_000_000.0);
    }

    /// Middle-drag pan in the camera's tangent plane.
    pub fn pan(&mut self, dx: f32, dy: f32) {
        let (sa, ca) = self.azimuth.sin_cos();
        let right    = Vec3::new(-sa, 0.0, ca);
        let up_world = Vec3::Y;
        let scale    = self.distance * 0.002;
        self.target -= right    * dx * scale;
        self.target += up_world * dy * scale;
    }

    // ---- View presets -------------------------------------------------------

    pub fn set_iso(&mut self) {
        self.azimuth   = FRAC_PI_4;
        self.elevation = 0.615;
    }

    pub fn set_top(&mut self) {
        self.azimuth   = 0.0;
        self.elevation = FRAC_PI_2 - 0.001;
    }

    pub fn set_bottom(&mut self) {
        self.azimuth   = 0.0;
        self.elevation = -(FRAC_PI_2 - 0.001);
    }

    pub fn set_front(&mut self) {
        self.azimuth   = 0.0;
        self.elevation = 0.0;
    }

    pub fn set_back(&mut self) {
        self.azimuth   = PI;
        self.elevation = 0.0;
    }

    pub fn set_right(&mut self) {
        self.azimuth   = FRAC_PI_2;
        self.elevation = 0.0;
    }

    pub fn set_left(&mut self) {
        self.azimuth   = -FRAC_PI_2;
        self.elevation = 0.0;
    }

    /// Fit camera to a bounding box — target = center, distance chosen so the
    /// whole box is visible with a comfortable margin.
    pub fn fit_to_bounds(&mut self, bmin: Vec3, bmax: Vec3) {
        let center = (bmin + bmax) * 0.5;
        let diagonal = bmax.distance(bmin);
        self.target   = center;
        self.distance = (diagonal * 0.9 / (self.fov_y * 0.5).tan()).max(1.0);
    }

    /// Point at world origin without changing orientation or distance.
    pub fn reset_to_origin(&mut self) {
        self.target = Vec3::ZERO;
    }
}
