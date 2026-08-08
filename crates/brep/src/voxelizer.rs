use std::collections::{HashMap, HashSet};
use slotmap::Key;
use cadcore::{
    math::{Point3, Vec3, UnitVec3, Frame3},
    geom::{Plane3, CylSurf, SphereSurf, TorusSurf},
    topo::{BRep, Face, FaceGeom, FaceExtent, FaceNormal, FaceBoundary, VertexId},
};
use fem_solver::types::{CurrentAxis, MeshType};
use fem_solver::FemMesh;

fn normalize_or_zero(v: Vec3) -> Vec3 {
    v.try_normalize().unwrap_or(Vec3::ZERO)
}

/// Project 3D points to 2D by dropping the coordinate corresponding to the largest plane normal component.
fn project_to_2d(pts: &[Point3], plane_normal: Vec3) -> (Vec<[f64; 2]>, usize) {
    let nx = plane_normal.x.abs();
    let ny = plane_normal.y.abs();
    let nz = plane_normal.z.abs();

    let drop_idx = if nx > ny && nx > nz {
        0 // Drop X, keep (Y, Z)
    } else if ny > nx && ny > nz {
        1 // Drop Y, keep (X, Z)
    } else {
        2 // Drop Z, keep (X, Y)
    };

    let projected = pts.iter().map(|p| {
        match drop_idx {
            0 => [p.y, p.z],
            1 => [p.x, p.z],
            _ => [p.x, p.y],
        }
    }).collect();

    (projected, drop_idx)
}

/// Standard 2D point-in-polygon ray-casting test.
fn point_in_polygon(q: [f64; 2], poly: &[[f64; 2]]) -> bool {
    let mut inside = false;
    let n = poly.len();
    if n < 3 {
        return false;
    }
    let mut j = n - 1;
    for i in 0..n {
        let pi = poly[i];
        let pj = poly[j];
        if ((pi[1] > q[1]) != (pj[1] > q[1]))
            && (q[0] < (pj[0] - pi[0]) * (q[1] - pi[1]) / (pj[1] - pi[1]) + pi[0])
        {
            inside = !inside;
        }
        j = i;
    }
    inside
}

/// Check if a 3D point Q lies within the Face boundaries / extent.
fn is_point_on_face(q: Point3, face: &Face) -> bool {
    match &face.extent {
        FaceExtent::Disk { radius } => {
            if let FaceGeom::Plane(plane) = &face.geom {
                let d = (q - plane.frame.origin).length();
                return d <= *radius + 1.0e-4;
            }
        }
        FaceExtent::PartialDisk { radius, start_angle, end_angle } => {
            if let FaceGeom::Plane(plane) = &face.geom {
                let d_vec = q - plane.frame.origin;
                let d = d_vec.length();
                if d <= *radius + 1.0e-4 {
                    // Check angle in plane XY frame
                    let x_proj = plane.frame.x.dot_vec(d_vec);
                    let y_proj = plane.frame.y.dot_vec(d_vec);
                    let angle = y_proj.atan2(x_proj);
                    return angle >= *start_angle - 1.0e-4 && angle <= *end_angle + 1.0e-4;
                }
            }
        }
        FaceExtent::Polygon { points } => {
            if let FaceGeom::Plane(plane) = &face.geom {
                let (poly_2d, drop_idx) = project_to_2d(points, plane.frame.z.as_vec());
                let q_2d = match drop_idx {
                    0 => [q.y, q.z],
                    1 => [q.x, q.z],
                    _ => [q.x, q.y],
                };
                return point_in_polygon(q_2d, &poly_2d);
            }
        }
        FaceExtent::Cylinder { length, .. } => {
            if let FaceGeom::Cylinder(cyl) = &face.geom {
                let proj = cyl.frame.z.dot_vec(q - cyl.frame.origin);
                return proj >= -1.0e-4 && proj <= *length + 1.0e-4;
            }
        }
        FaceExtent::PartialCylinder { length, arc_start_angle, arc_end_angle, arc_ref_dir } => {
            if let FaceGeom::Cylinder(cyl) = &face.geom {
                let proj = cyl.frame.z.dot_vec(q - cyl.frame.origin);
                if proj >= -1.0e-4 && proj <= *length + 1.0e-4 {
                    let rad_vec = (q - cyl.frame.origin) - cyl.frame.z.as_vec() * proj;
                    let right = UnitVec3::try_from_vec(cyl.frame.z.as_vec().cross(arc_ref_dir.as_vec())).unwrap_or(cyl.frame.y);
                    let x_proj = arc_ref_dir.dot_vec(rad_vec);
                    let y_proj = right.dot_vec(rad_vec);
                    let angle = y_proj.atan2(x_proj);
                    return angle >= *arc_start_angle - 1.0e-4 && angle <= *arc_end_angle + 1.0e-4;
                }
            }
        }
        FaceExtent::CylinderArcFace { length, arc_start_angle, arc_end_angle, arc_ref_dir } => {
            if let FaceGeom::Cylinder(cyl) = &face.geom {
                let proj = cyl.frame.z.dot_vec(q - cyl.frame.origin);
                if proj >= -1.0e-4 && proj <= *length + 1.0e-4 {
                    let rad_vec = (q - cyl.frame.origin) - cyl.frame.z.as_vec() * proj;
                    let right = UnitVec3::try_from_vec(cyl.frame.z.as_vec().cross(arc_ref_dir.as_vec())).unwrap_or(cyl.frame.y);
                    let x_proj = arc_ref_dir.dot_vec(rad_vec);
                    let y_proj = right.dot_vec(rad_vec);
                    let angle = y_proj.atan2(x_proj);
                    return angle >= *arc_start_angle - 1.0e-4 && angle <= *arc_end_angle + 1.0e-4;
                }
            }
        }
        FaceExtent::RoundedRectCap { axis, umin, umax, vmin, vmax, radius: _, w, plus: _ } => {
            if let FaceGeom::Plane(_) = &face.geom {
                // The cap's extents live in the prism's own (u, v, w) basis, so
                // the test is a plain world-space split — valid for X-, Y- and
                // Z-normal plates.  The corner fillets are ignored (the cap is
                // treated as its bounding rectangle), as before.
                let (u, v, wq) = axis.split(q);
                return (wq - *w).abs() <= 1.0e-4
                    && u >= *umin - 1.0e-4
                    && u <= *umax + 1.0e-4
                    && v >= *vmin - 1.0e-4
                    && v <= *vmax + 1.0e-4;
            }
        }
        _ => {
            // General topological check: project to nearest surface and check containment
            match &face.geom {
                FaceGeom::Sphere(s) => {
                    // Check sphere radius
                    let d = (q - s.centre).length();
                    return d <= s.radius + 1.0e-4;
                }
                FaceGeom::Plane(plane) => {
                    let d = (q - plane.frame.origin).length();
                    return d <= 2.0; // fallback radius
                }
                _ => {}
            }
        }
    }
    false
}

/// Compute all Z intersections of the vertical ray passing through (x, y) with a Face.
fn intersect_z_with_face(x: f64, y: f64, face: &Face, intersections: &mut Vec<f64>) {
    match &face.geom {
        FaceGeom::Plane(plane) => {
            let n = plane.frame.z;
            if n.as_vec().z.abs() > 1.0e-6 {
                // Solve: n.x * (x - origin.x) + n.y * (y - origin.y) + n.z * (z - origin.z) = 0
                let z = plane.frame.origin.z - (n.as_vec().x * (x - plane.frame.origin.x) + n.as_vec().y * (y - plane.frame.origin.y)) / n.as_vec().z;
                let q = Point3::new(x, y, z);
                if is_point_on_face(q, face) {
                    intersections.push(z);
                }
            }
        }
        FaceGeom::Cylinder(cyl) => {
            // Voxel Z-line: Q(z) = [x, y, z]
            // Solve distance to cylinder axis is radius:
            //   ||(Q - origin) - ((Q - origin) . axis) * axis||^2 = R^2
            let w = Point3::new(x, y, 0.0) - cyl.frame.origin;
            let axis = cyl.frame.z.as_vec();

            // A = D - (D . axis) * axis  where D = [0, 0, 1]
            let a_vec = Vec3::new(-axis.x * axis.z, -axis.y * axis.z, 1.0 - axis.z * axis.z);
            let b_vec = w - axis * w.dot(axis);

            let a = a_vec.length_sq();
            let b = 2.0 * a_vec.dot(b_vec);
            let c = b_vec.length_sq() - cyl.radius * cyl.radius;

            if a.abs() > 1.0e-9 {
                let disc = b * b - 4.0 * a * c;
                if disc >= 0.0 {
                    let sqrt_disc = disc.sqrt();
                    let z1 = (-b - sqrt_disc) / (2.0 * a);
                    let z2 = (-b + sqrt_disc) / (2.0 * a);

                    for z in [z1, z2] {
                        let q = Point3::new(x, y, z);
                        if is_point_on_face(q, face) {
                            intersections.push(z);
                        }
                    }
                }
            }
        }
        FaceGeom::Sphere(sphere) => {
            // Solve sphere intersection: (x - cx)^2 + (y - cy)^2 + (z - cz)^2 = R^2
            let dx = x - sphere.centre.x;
            let dy = y - sphere.centre.y;
            let r2 = sphere.radius * sphere.radius;
            let d2 = dx * dx + dy * dy;
            if d2 <= r2 {
                let dz = (r2 - d2).sqrt();
                let z1 = sphere.centre.z - dz;
                let z2 = sphere.centre.z + dz;

                for z in [z1, z2] {
                    let q = Point3::new(x, y, z);
                    if is_point_on_face(q, face) {
                        intersections.push(z);
                    }
                }
            }
        }
        _ => {}
    }
}

/// Compute distance from a Point to a Face. Used for boundary node tagging.
fn distance_point_to_face(p: Point3, face: &Face) -> f64 {
    match &face.geom {
        FaceGeom::Plane(plane) => {
            let n = plane.frame.z;
            let dist_to_plane = n.dot_vec(p - plane.frame.origin).abs();
            // Project point onto plane
            let q = p - n.as_vec() * n.dot_vec(p - plane.frame.origin);
            if is_point_on_face(q, face) {
                dist_to_plane
            } else {
                f64::INFINITY
            }
        }
        FaceGeom::Cylinder(cyl) => {
            let axis = cyl.frame.z.as_vec();
            let proj = axis.dot(p - cyl.frame.origin);
            let radial_pt = cyl.frame.origin + axis * proj;
            let radial_vec = p - radial_pt;
            let radial_dist = radial_vec.length();
            let dist_to_cyl = (radial_dist - cyl.radius).abs();
            // Project point onto cylinder carrier surface
            let q = radial_pt + normalize_or_zero(radial_vec) * cyl.radius;
            if is_point_on_face(q, face) {
                dist_to_cyl
            } else {
                f64::INFINITY
            }
        }
        FaceGeom::Sphere(sphere) => {
            let radial_vec = p - sphere.centre;
            let radial_dist = radial_vec.length();
            let dist_to_sphere = (radial_dist - sphere.radius).abs();
            let q = sphere.centre + normalize_or_zero(radial_vec) * sphere.radius;
            if is_point_on_face(q, face) {
                dist_to_sphere
            } else {
                f64::INFINITY
            }
        }
        _ => f64::INFINITY
    }
}

/// Build a voxelized FemMesh from a cadcore BRep.
pub fn build_voxel_mesh_from_brep(
    brep: &BRep,
    target_element_size: f64,
    source_face_ids: &[u32],
    sink_face_ids: &[u32],
    sigma_scaffold: f64,
) -> Result<FemMesh, String> {
    if brep.vertices.is_empty() {
        return Err("BRep contains no vertices".to_string());
    }

    // 1. Calculate bounding box of BRep
    let mut xmin = f64::MAX;
    let mut xmax = f64::MIN;
    let mut ymin = f64::MAX;
    let mut ymax = f64::MIN;
    let mut zmin = f64::MAX;
    let mut zmax = f64::MIN;

    for vtx in brep.vertices.values() {
        xmin = xmin.min(vtx.point.x);
        xmax = xmax.max(vtx.point.x);
        ymin = ymin.min(vtx.point.y);
        ymax = ymax.max(vtx.point.y);
        zmin = zmin.min(vtx.point.z);
        zmax = zmax.max(vtx.point.z);
    }

    // Add padding of 1 element size
    let h = target_element_size;
    let origin = [xmin - h, ymin - h, zmin - h];
    let end_coords = [xmax + h, ymax + h, zmax + h];

    let nx = ((end_coords[0] - origin[0]) / h).ceil() as usize;
    let ny = ((end_coords[1] - origin[1]) / h).ceil() as usize;
    let nz = ((end_coords[2] - origin[2]) / h).ceil() as usize;

    if nx * ny * nz > 5_000_000 {
        return Err(format!(
            "Mesh size too large ({} elements). Increase target element size.",
            nx * ny * nz
        ));
    }

    // 2. Scanline Voxelization
    let mut voxel_occupancy = vec![false; nx * ny * nz];

    for i in 0..nx {
        let x = origin[0] + (i as f64 + 0.5) * h;
        for j in 0..ny {
            let y = origin[1] + (j as f64 + 0.5) * h;

            // Find all Z intersections for this column
            let mut z_ints = Vec::new();
            for face in brep.faces.values() {
                intersect_z_with_face(x, y, face, &mut z_ints);
            }

            // Sort Z intersections
            z_ints.sort_by(|a, b| a.partial_cmp(b).unwrap());

            // Assign occupancy based on ray crossings
            for k in 0..nz {
                let z = origin[2] + (k as f64 + 0.5) * h;
                
                // Count intersections below the cell center
                let mut crossings = 0;
                for &zi in &z_ints {
                    if zi < z {
                        crossings += 1;
                    } else {
                        break;
                    }
                }

                if crossings % 2 == 1 {
                    voxel_occupancy[(k * ny + j) * nx + i] = true;
                }
            }
        }
    }

    // 3. Assemble shared nodes and hex elements
    let mut active_nodes = HashSet::new();
    let mut elements_raw = Vec::new();

    // Map cell (i, j, k) to element index
    let mut cell_element = vec![-1i32; nx * ny * nz];

    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                let idx = (k * ny + j) * nx + i;
                if voxel_occupancy[idx] {
                    // Gather the 8 node grid coordinates
                    let mut element_nodes = [0u32; 8];
                    for m in 0..8 {
                        let offset = crate::voxelizer::HEX_NODE_OFFSETS[m];
                        let ni = i + offset[0] as usize;
                        let nj = j + offset[1] as usize;
                        let nk = k + offset[2] as usize;
                        let node_key = (nk * (ny + 1) + nj) * (nx + 1) + ni;
                        active_nodes.insert(node_key);
                        element_nodes[m] = node_key as u32;
                    }
                    let el_idx = elements_raw.len() as i32;
                    elements_raw.push(element_nodes);
                    cell_element[idx] = el_idx;
                }
            }
        }
    }

    if elements_raw.is_empty() {
        return Err("Voxelization yielded an empty mesh. Check model dimensions and element size.".to_string());
    }

    // Sort and linearize active nodes
    let mut active_nodes_sorted: Vec<usize> = active_nodes.into_iter().collect();
    active_nodes_sorted.sort();

    // Map grid node keys to linear index [0..node_count]
    let mut node_to_linear: HashMap<usize, u32> = HashMap::new();
    let mut nodes = Vec::with_capacity(active_nodes_sorted.len());

    for (linear_idx, &node_key) in active_nodes_sorted.iter().enumerate() {
        node_to_linear.insert(node_key, linear_idx as u32);
        // Deconstruct node_key back to (ni, nj, nk) coordinates
        let ni = node_key % (nx + 1);
        let nj = (node_key / (nx + 1)) % (ny + 1);
        let nk = node_key / ((nx + 1) * (ny + 1));
        
        let px = origin[0] + ni as f64 * h;
        let py = origin[1] + nj as f64 * h;
        let pz = origin[2] + nk as f64 * h;

        nodes.push([px as f32, py as f32, pz as f32]);
    }

    // Remap element node indices
    let mut elements = Vec::with_capacity(elements_raw.len());
    for el in elements_raw {
        let mut remapped = [0u32; 8];
        for m in 0..8 {
            remapped[m] = *node_to_linear.get(&(el[m] as usize)).unwrap();
        }
        elements.push(remapped);
    }

    let element_sigma = vec![sigma_scaffold; elements.len()];

    // 4. Tag Dirichlet boundaries (electrodes)
    let mut input_nodes = Vec::new();
    let mut output_nodes = Vec::new();

    // Group selected source/sink FaceIds into sets
    let source_set: HashSet<u32> = source_face_ids.iter().cloned().collect();
    let sink_set: HashSet<u32> = sink_face_ids.iter().cloned().collect();

    // Resolve Face pointer mappings matching the numeric hash
    let mut source_faces = Vec::new();
    let mut sink_faces = Vec::new();

    for (fid, face) in &brep.faces {
        let raw_id = fid.data().as_ffi() as u32;
        if source_set.contains(&raw_id) {
            source_faces.push(face);
        }
        if sink_set.contains(&raw_id) {
            sink_faces.push(face);
        }
    }

    // Check each node's proximity to the electrode faces
    let tag_tol = h * 0.5; // tolerance of half element size
    for (node_idx, &pt) in nodes.iter().enumerate() {
        let node_pt = Point3::new(pt[0] as f64, pt[1] as f64, pt[2] as f64);
        
        // Check source electrode faces
        for face in &source_faces {
            if distance_point_to_face(node_pt, face) <= tag_tol {
                input_nodes.push(node_idx as u32);
                break;
            }
        }

        // Check sink electrode faces
        for face in &sink_faces {
            if distance_point_to_face(node_pt, face) <= tag_tol {
                output_nodes.push(node_idx as u32);
                break;
            }
        }
    }

    // 5. Generate boundary faces & surface tris for rendering
    let mut boundary_faces = Vec::new();
    let mut surface_tris = Vec::new();

    // Help generate boundary: trace element faces and count occurrences (only once is exterior boundary)
    let mut face_count: HashMap<[u32; 4], u32> = HashMap::new();
    for el in &elements {
        // A hex element has 6 faces
        let hex_faces = [
            [el[0], el[3], el[2], el[1]], // bottom (z=0)
            [el[4], el[5], el[6], el[7]], // top (z=1)
            [el[0], el[1], el[5], el[4]], // front (y=0)
            [el[2], el[3], el[7], el[6]], // back (y=1)
            [el[0], el[4], el[7], el[3]], // left (x=0)
            [el[1], el[2], el[6], el[5]], // right (x=1)
        ];
        for f in hex_faces {
            let mut key = f;
            key.sort();
            *face_count.entry(key).or_default() += 1;
        }
    }

    // Collect faces used exactly once
    for el in &elements {
        let hex_faces = [
            [el[0], el[3], el[2], el[1]], // bottom
            [el[4], el[5], el[6], el[7]], // top
            [el[0], el[1], el[5], el[4]], // front
            [el[2], el[3], el[7], el[6]], // back
            [el[0], el[4], el[7], el[3]], // left
            [el[1], el[2], el[6], el[5]], // right
        ];
        for f in hex_faces {
            let mut key = f;
            key.sort();
            if face_count.get(&key).copied().unwrap_or(0) == 1 {
                boundary_faces.push(f);
                // Split quad to two triangles for direct WebGL rendering
                surface_tris.push([f[0], f[1], f[2]]);
                surface_tris.push([f[0], f[2], f[3]]);
            }
        }
    }

    Ok(FemMesh {
        h: h as f32,
        origin: [origin[0] as f32, origin[1] as f32, origin[2] as f32],
        dims: [nx, ny, nz],
        kind: MeshType::Voxel,
        nodes,
        elements,
        element_sigma,
        tets: Vec::new(),
        tet_sigma: Vec::new(),
        boundary_faces,
        surface_tris,
        cell_element,
        input_nodes,
        output_nodes,
    })
}

const HEX_NODE_OFFSETS: [[usize; 3]; 8] = [
    [0, 0, 0],
    [1, 0, 0],
    [1, 1, 0],
    [0, 1, 0],
    [0, 0, 1],
    [1, 0, 1],
    [1, 1, 1],
    [0, 1, 1],
];

/// Build a conformal tetrahedral FemMesh from a cadcore BRep.
pub fn build_tet_mesh_from_brep(
    brep: &BRep,
    target_element_size: f64,
    source_face_ids: &[u32],
    sink_face_ids: &[u32],
    sigma_scaffold: f64,
) -> Result<FemMesh, String> {
    if brep.vertices.is_empty() {
        return Err("BRep contains no vertices".to_string());
    }

    // 1. Calculate bounding box of BRep
    let mut xmin = f64::MAX;
    let mut xmax = f64::MIN;
    let mut ymin = f64::MAX;
    let mut ymax = f64::MIN;
    let mut zmin = f64::MAX;
    let mut zmax = f64::MIN;

    for vtx in brep.vertices.values() {
        xmin = xmin.min(vtx.point.x);
        xmax = xmax.max(vtx.point.x);
        ymin = ymin.min(vtx.point.y);
        ymax = ymax.max(vtx.point.y);
        zmin = zmin.min(vtx.point.z);
        zmax = zmax.max(vtx.point.z);
    }

    // Add padding of 1 element size
    let h = target_element_size;
    let origin = [xmin - h, ymin - h, zmin - h];
    let end_coords = [xmax + h, ymax + h, zmax + h];

    let nx = ((end_coords[0] - origin[0]) / h).ceil() as usize;
    let ny = ((end_coords[1] - origin[1]) / h).ceil() as usize;
    let nz = ((end_coords[2] - origin[2]) / h).ceil() as usize;

    if nx * ny * nz > 5_000_000 {
        return Err(format!(
            "Mesh size too large ({} elements). Increase target element size.",
            nx * ny * nz
        ));
    }

    let gnx = nx + 1;
    let gny = ny + 1;
    let gnz = nz + 1;

    // 2. Sample signed distance field at every grid corner
    let mut sdf = vec![0.0f32; gnx * gny * gnz];

    let num_threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    let chunk_size = gnx.div_ceil(num_threads).max(1);
    let sdf_ptr = sdf.as_mut_ptr() as usize;

    std::thread::scope(|scope| {
        for chunk_start in (0..gnx).step_by(chunk_size) {
            let chunk_end = (chunk_start + chunk_size).min(gnx);
            scope.spawn(move || {
                let local_sdf_ptr = sdf_ptr as *mut f32;
                for i in chunk_start..chunk_end {
                    let x = origin[0] + i as f64 * h;
                    for j in 0..gny {
                        let y = origin[1] + j as f64 * h;

                        // Ray-cast column
                        let mut z_ints = Vec::new();
                        for face in brep.faces.values() {
                            intersect_z_with_face(x, y, face, &mut z_ints);
                        }
                        z_ints.sort_by(|a, b| a.partial_cmp(b).unwrap());

                        for k in 0..gnz {
                            let z = origin[2] + k as f64 * h;

                            let mut crossings = 0;
                            for &zi in &z_ints {
                                if zi < z {
                                    crossings += 1;
                                } else {
                                    break;
                                }
                            }
                            let inside = crossings % 2 == 1;

                            let p = Point3::new(x, y, z);
                            let mut min_d = f64::INFINITY;
                            for face in brep.faces.values() {
                                let d = distance_point_to_face(p, face);
                                if d < min_d {
                                    min_d = d;
                                }
                            }
                            if min_d == f64::INFINITY {
                                let mut min_vtx_d = f64::INFINITY;
                                for vtx in brep.vertices.values() {
                                    let d = (p - vtx.point).length();
                                    if d < min_vtx_d {
                                        min_vtx_d = d;
                                    }
                                }
                                min_d = min_vtx_d;
                            }
                            if min_d == f64::INFINITY {
                                min_d = 1.0;
                            }

                            let val = if inside { min_d as f32 } else { -(min_d as f32) };
                            unsafe {
                                *local_sdf_ptr.add((k * gny + j) * gnx + i) = val;
                            }
                        }
                    }
                }
            });
        }
    });

    let cidx = |i: usize, j: usize, k: usize| (k * gny + j) * gnx + i;
    let pos_of = |lin: usize| {
        let i = lin % gnx;
        let j = (lin / gnx) % gny;
        let k = lin / (gnx * gny);
        [
            (origin[0] + i as f64 * h) as f32,
            (origin[1] + j as f64 * h) as f32,
            (origin[2] + k as f64 * h) as f32,
        ]
    };

    // 3. Marching tetrahedra
    let mut nodes: Vec<[f32; 3]> = Vec::new();
    let mut corner_node = HashMap::new();
    let mut edge_node = HashMap::new();
    let mut tets = Vec::new();

    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                let mut cl = [0usize; 8];
                let mut cf = [0.0f32; 8];
                for id in 0..8 {
                    let (dx, dy, dz) = (id & 1, (id >> 1) & 1, (id >> 2) & 1);
                    let l = cidx(i + dx, j + dy, k + dz);
                    cl[id] = l;
                    cf[id] = sdf[l];
                }
                if cf.iter().all(|&f| f < 0.0) {
                    continue;
                }
                for &tet in &fem_solver::mesh::KUHN_TETS {
                    fem_solver::mesh::emit_marching_tet(
                        [cl[tet[0]], cl[tet[1]], cl[tet[2]], cl[tet[3]]],
                        [cf[tet[0]], cf[tet[1]], cf[tet[2]], cf[tet[3]]],
                        &pos_of,
                        &mut nodes,
                        &mut corner_node,
                        &mut edge_node,
                        &mut tets,
                    );
                }
            }
        }
    }

    if tets.is_empty() {
        return Err("Marching tetrahedra yielded an empty mesh. Check model dimensions.".to_string());
    }

    // 4. Tag Dirichlet boundaries (electrodes)
    let mut input_nodes = Vec::new();
    let mut output_nodes = Vec::new();

    let source_set: HashSet<u32> = source_face_ids.iter().cloned().collect();
    let sink_set: HashSet<u32> = sink_face_ids.iter().cloned().collect();

    let mut source_faces = Vec::new();
    let mut sink_faces = Vec::new();

    for (fid, face) in &brep.faces {
        let raw_id = fid.data().as_ffi() as u32;
        if source_set.contains(&raw_id) {
            source_faces.push(face);
        }
        if sink_set.contains(&raw_id) {
            sink_faces.push(face);
        }
    }

    let tag_tol = h * 0.5;
    for (node_idx, &pt) in nodes.iter().enumerate() {
        let node_pt = Point3::new(pt[0] as f64, pt[1] as f64, pt[2] as f64);
        
        for face in &source_faces {
            if distance_point_to_face(node_pt, face) <= tag_tol {
                input_nodes.push(node_idx as u32);
                break;
            }
        }

        for face in &sink_faces {
            if distance_point_to_face(node_pt, face) <= tag_tol {
                output_nodes.push(node_idx as u32);
                break;
            }
        }
    }

    // 5. Drop components not connected to electrodes
    keep_tet_components_touching_tags(&nodes, &mut tets, &input_nodes, &output_nodes);
    if tets.is_empty() {
        return Err("Electrode connectivity check dropped all elements. Make sure electrodes are placed on solid parts.".to_string());
    }

    // Compact nodes
    let (mut nodes, tets) = fem_solver::mesh::compact_tet_nodes(nodes, tets);

    // Re-evaluate input and output node indices after compaction
    let mut input_nodes = Vec::new();
    let mut output_nodes = Vec::new();
    for (node_idx, &pt) in nodes.iter().enumerate() {
        let node_pt = Point3::new(pt[0] as f64, pt[1] as f64, pt[2] as f64);
        for face in &source_faces {
            if distance_point_to_face(node_pt, face) <= tag_tol {
                input_nodes.push(node_idx as u32);
                break;
            }
        }
        for face in &sink_faces {
            if distance_point_to_face(node_pt, face) <= tag_tol {
                output_nodes.push(node_idx as u32);
                break;
            }
        }
    }

    // Extract surface triangles for rendering
    let surface_tris = fem_solver::mesh::tet_boundary_tris(&tets);

    // 6. Smooth the mesh
    fem_solver::mesh::smooth_tet_mesh(
        &mut nodes,
        &tets,
        &surface_tris,
        &input_nodes,
        &output_nodes,
        4,
    );

    let tet_sigma = vec![sigma_scaffold; tets.len()];

    Ok(FemMesh {
        h: h as f32,
        origin: [origin[0] as f32, origin[1] as f32, origin[2] as f32],
        dims: [nx, ny, nz],
        kind: MeshType::Tetrahedral,
        nodes,
        elements: Vec::new(),
        element_sigma: Vec::new(),
        tets,
        tet_sigma,
        boundary_faces: Vec::new(),
        surface_tris,
        cell_element: Vec::new(),
        input_nodes,
        output_nodes,
    })
}

fn keep_tet_components_touching_tags(
    nodes: &[[f32; 3]],
    tets: &mut Vec<[u32; 4]>,
    input_nodes: &[u32],
    output_nodes: &[u32],
) {
    let mut tagged = vec![false; nodes.len()];
    for &idx in input_nodes {
        tagged[idx as usize] = true;
    }
    for &idx in output_nodes {
        tagged[idx as usize] = true;
    }

    let mut node_to_tets: std::collections::HashMap<u32, Vec<usize>> = std::collections::HashMap::new();
    for (ti, t) in tets.iter().enumerate() {
        for &n in t {
            node_to_tets.entry(n).or_default().push(ti);
        }
    }
    let mut comp = vec![u32::MAX; tets.len()];
    let mut comp_elec = Vec::new();
    let mut stack = Vec::new();
    for start in 0..tets.len() {
        if comp[start] != u32::MAX {
            continue;
        }
        let id = comp_elec.len() as u32;
        comp_elec.push(false);
        comp[start] = id;
        stack.push(start);
        while let Some(ti) = stack.pop() {
            for &n in &tets[ti] {
                if tagged[n as usize] {
                    comp_elec[id as usize] = true;
                }
                if let Some(neigh) = node_to_tets.get(&n) {
                    for &nt in neigh {
                        if comp[nt] == u32::MAX {
                            comp[nt] = id;
                            stack.push(nt);
                        }
                    }
                }
            }
        }
    }
    let mut idx = 0;
    tets.retain(|_| {
        let keep = comp_elec[comp[idx] as usize];
        idx += 1;
        keep
    });
}

