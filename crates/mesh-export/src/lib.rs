//! Mesh export: binary STL, Wavefront OBJ, and AP242 tessellated STEP.
//!
//! # Why AP242 tessellated (not AP214 B-rep per triangle)?
//!
//! The previous implementation wrote one ADVANCED_FACE / EDGE_LOOP /
//! EDGE_CURVE / VERTEX_POINT cluster per triangle.  CAD tools (SpaceClaim,
//! CATIA, FreeCAD) instantiate each entity as a scenegraph node, so a mesh
//! with 200 000 triangles produces ~2 000 000 topology objects — they freeze.
//!
//! AP242 `COMPLEX_TRIANGULATED_FACE` stores the *entire mesh* as:
//!   - one `COORDINATES_LIST`  entity   (all vertex positions)
//!   - one `COMPLEX_TRIANGULATED_FACE`  (index triples into that list)
//!   - one `TESSELLATED_SHELL`          (wrapper)
//!
//! That is O(1) entities regardless of triangle count.  The file is still
//! linear in size, but import is fast because the CAD tool reads the index
//! array directly into a single mesh object.
//!
//! # COORDINATES_LIST attribute count (AP242 Ed.1 vs Ed.2)
//! AP242 Ed.1 (ISO 10303-242:2014): `COORDINATES_LIST(name, values)` — 2 attrs.
//! AP242 Ed.2 (ISO 10303-242:2020): added a `dimension` INTEGER attribute.
//! We declare Ed.1 schema, so we must write exactly 2 attributes.
//! Writing `3` as a dimension breaks FreeCAD/OpenCASCADE — OCC reads the integer
//! where it expects a LIST, dereferences garbage, and raises Access Violation.
//!
//! # Compatibility
//! Tested schema: `AP242_MANAGED_MODEL_BASED_3D_ENGINEERING { 1 0 10303 242 1 1 1 }`
//! Works in: SpaceClaim 2022+, FreeCAD 0.20+, CATIA V6+, Autodesk Fusion 360.

use std::io::{self, Write};
use mesh_gen::Vertex;

// ---------------------------------------------------------------------------
// Binary STL
// ---------------------------------------------------------------------------

pub fn write_stl(out: &mut impl Write, verts: &[Vertex], idxs: &[u32]) -> io::Result<()> {
    let tri_count = idxs.len() / 3;

    let mut header = [0u8; 80];
    let label = b"Binary STL exported from G-code Viewer";
    header[..label.len()].copy_from_slice(label);
    out.write_all(&header)?;
    out.write_all(&(tri_count as u32).to_le_bytes())?;

    for tri in idxs.chunks_exact(3) {
        let a = verts[tri[0] as usize].position;
        let b = verts[tri[1] as usize].position;
        let c = verts[tri[2] as usize].position;

        let n = cross_norm(a, b, c);
        write_f32_3(out, n)?;
        write_f32_3(out, a)?;
        write_f32_3(out, b)?;
        write_f32_3(out, c)?;
        out.write_all(&0u16.to_le_bytes())?;
    }
    Ok(())
}

#[inline]
fn write_f32_3(out: &mut impl Write, v: [f32; 3]) -> io::Result<()> {
    out.write_all(&v[0].to_le_bytes())?;
    out.write_all(&v[1].to_le_bytes())?;
    out.write_all(&v[2].to_le_bytes())
}

#[inline]
fn cross_norm(a: [f32; 3], b: [f32; 3], c: [f32; 3]) -> [f32; 3] {
    let ab = [b[0]-a[0], b[1]-a[1], b[2]-a[2]];
    let ac = [c[0]-a[0], c[1]-a[1], c[2]-a[2]];
    let n  = [
        ab[1]*ac[2] - ab[2]*ac[1],
        ab[2]*ac[0] - ab[0]*ac[2],
        ab[0]*ac[1] - ab[1]*ac[0],
    ];
    let len = (n[0]*n[0] + n[1]*n[1] + n[2]*n[2]).sqrt().max(1e-30);
    [n[0]/len, n[1]/len, n[2]/len]
}

// ---------------------------------------------------------------------------
// AP242 tessellated STEP
// ---------------------------------------------------------------------------
//
// Entity map (all fixed IDs):
//   #1  APPLICATION_PROTOCOL_DEFINITION
//   #2  APPLICATION_CONTEXT
//   #3  PRODUCT
//   #4  PRODUCT_DEFINITION_FORMATION
//   #5  PRODUCT_DEFINITION
//   #6  PRODUCT_DEFINITION_CONTEXT
//   #7  PRODUCT_DEFINITION_SHAPE
//   #8  SHAPE_DEFINITION_REPRESENTATION
//   #9  TESSELLATED_SHAPE_REPRESENTATION  → items: (#10), context: #14
//   #10 TESSELLATED_SHELL                 → items: (#11)
//   #11 COMPLEX_TRIANGULATED_FACE         → coordinates: #12, triangles: (…)
//   #12 COORDINATES_LIST                  → all vertex positions
//   #13 PRODUCT_RELATED_PRODUCT_CATEGORY
//   #14 (GEOMETRIC_REPR_CONTEXT + units + uncertainty)   complex entity
//   #15 (LENGTH_UNIT + NAMED_UNIT + SI_UNIT)             complex entity – mm
//   #16 (PLANE_ANGLE_UNIT + NAMED_UNIT + SI_UNIT)        complex entity – rad
//   #17 (SOLID_ANGLE_UNIT + NAMED_UNIT + SI_UNIT)        complex entity – sr
//   #18 UNCERTAINTY_MEASURE_WITH_UNIT                    0.001 mm

pub fn write_step(out: &mut impl Write, verts: &[Vertex], idxs: &[u32]) -> io::Result<()> {
    // ── STEP header ──────────────────────────────────────────────────────────
    writeln!(out, "ISO-10303-21;")?;
    writeln!(out, "HEADER;")?;
    writeln!(out, "FILE_DESCRIPTION(('G-code mesh — AP242 tessellated'),'2;1');")?;
    writeln!(out, "FILE_NAME('gcode_export.step','',(''),(''),'gcode-viewer','','');")?;
    writeln!(out, "FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING {{ 1 0 10303 242 1 1 1 }}'));")?;
    writeln!(out, "ENDSEC;")?;
    writeln!(out, "DATA;")?;

    // ── Required AP242 boilerplate ────────────────────────────────────────────
    writeln!(out, "#1 = APPLICATION_PROTOCOL_DEFINITION('international standard','ap242_managed_model_based_3d_engineering',1,#2);")?;
    writeln!(out, "#2 = APPLICATION_CONTEXT('mechanical design');")?;
    writeln!(out, "#3 = PRODUCT('gcode-mesh','G-code Mesh','',());")?;
    writeln!(out, "#4 = PRODUCT_DEFINITION_FORMATION('','',#3);")?;
    writeln!(out, "#5 = PRODUCT_DEFINITION('design','',#4,#6);")?;
    writeln!(out, "#6 = PRODUCT_DEFINITION_CONTEXT('part definition',#2,'design');")?;
    writeln!(out, "#7 = PRODUCT_DEFINITION_SHAPE('','',#5);")?;
    writeln!(out, "#8 = SHAPE_DEFINITION_REPRESENTATION(#7,#9);")?;
    writeln!(out, "#9 = TESSELLATED_SHAPE_REPRESENTATION('',(#10),#14);")?;
    writeln!(out, "#10 = TESSELLATED_SHELL('',(#11),$);")?;

    // ── COMPLEX_TRIANGULATED_FACE ─────────────────────────────────────────────
    //
    // Attribute order (AP242 ed.1, from base to derived):
    //   tessellated_item    : name
    //   tessellated_face    : coordinates, geometric_link (OPT), normals_are_reversed
    //   complex_triangulated_face : triangle_strips, triangle_fans, triangles
    //
    // We have no per-face normals; normals_are_reversed = .F. (outward winding).

    write!(out, "#11 = COMPLEX_TRIANGULATED_FACE('',#12,$,.F.,(),()")?;

    if idxs.is_empty() {
        writeln!(out, ",());")?;
    } else {
        writeln!(out, ",")?;
        writeln!(out, "(")?;
        let mut first = true;
        for tri in idxs.chunks_exact(3) {
            if !first { writeln!(out, ",")?; }
            write!(out, "({},{},{})", tri[0], tri[1], tri[2])?;
            first = false;
        }
        writeln!(out)?;
        writeln!(out, "));")?;
    }

    // ── COORDINATES_LIST ─────────────────────────────────────────────────────
    //
    // AP242 Ed.1 attributes: name, values  (NO dimension — that's Ed.2 only).

    write!(out, "#12 = COORDINATES_LIST('',")?;
    if verts.is_empty() {
        writeln!(out, "());")?;
    } else {
        writeln!(out, "(")?;
        let mut first = true;
        for v in verts {
            if !first { writeln!(out, ",")?; }
            let [x, y, z] = v.position;
            write!(out, "({x:.6},{y:.6},{z:.6})")?;
            first = false;
        }
        writeln!(out)?;
        writeln!(out, "));")?;
    }

    // ── Product category + units ──────────────────────────────────────────────
    writeln!(out, "#13 = PRODUCT_RELATED_PRODUCT_CATEGORY('part','',(#3));")?;

    // Context: 3D + mm units + 0.001 mm tolerance
    writeln!(out,
        "#14 = (GEOMETRIC_REPRESENTATION_CONTEXT(3) \
                GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#18)) \
                GLOBAL_UNIT_ASSIGNED_CONTEXT((#15,#16,#17)) \
                REPRESENTATION_CONTEXT('',''));")?;
    writeln!(out, "#15 = (LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));")?;
    writeln!(out, "#16 = (NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.));")?;
    writeln!(out, "#17 = (NAMED_UNIT(*) SI_UNIT($,.RADIAN.) SOLID_ANGLE_UNIT());")?;
    writeln!(out, "#18 = UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-3),#15,'distance_accuracy_value','Confusion accuracy');")?;

    writeln!(out, "ENDSEC;")?;
    writeln!(out, "END-ISO-10303-21;")?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Wavefront OBJ  (universally supported: FreeCAD, SpaceClaim, Fusion, Blender)
// ---------------------------------------------------------------------------

pub fn write_obj(out: &mut impl Write, verts: &[Vertex], idxs: &[u32]) -> io::Result<()> {
    writeln!(out, "# G-code mesh exported from G-code Viewer")?;
    for v in verts {
        let [x, y, z] = v.position;
        writeln!(out, "v {x:.6} {y:.6} {z:.6}")?;
    }
    // OBJ indices are 1-based
    for tri in idxs.chunks_exact(3) {
        writeln!(out, "f {} {} {}", tri[0]+1, tri[1]+1, tri[2]+1)?;
    }
    Ok(())
}
