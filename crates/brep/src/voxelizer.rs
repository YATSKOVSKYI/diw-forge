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
        FaceExtent::RoundedRectCap { xmin, xmax, zmin, zmax, radius: _, y, plus_y: _ } => {
            if let FaceGeom::Plane(plane) = &face.geom {
                // Approximate rounded cap as a plain bounding box face
                let proj_x = plane.frame.x.dot_vec(q - plane.frame.origin);
                let proj_z = plane.frame.z.dot_vec(q - plane.frame.origin);
                let proj_y = plane.frame.y.dot_vec(q - plane.frame.origin);
                return (proj_y - *y).abs() <= 1.0e-4
                    && proj_x >= *xmin - 1.0e-4
                    && proj_x <= *xmax + 1.0e-4
                    && proj_z >= *zmin - 1.0e-4
                    && proj_z <= *zmax + 1.0e-4;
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
