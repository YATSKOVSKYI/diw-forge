use brep;

mod common;
use common::manifold_violations;

fn validate_torus_normals(step: &str) -> usize {
    let mut n_inward = 0;
    if let Ok(b) = brep::read_step_to_brep(step) {
        use cadcore::topo::FaceGeom;
        use cadcore::topo::FaceNormal;
        use cadcore::math::{Vec3, Point3};
        for (_fid, f) in b.faces.iter() {
            if let FaceGeom::Torus(t) = &f.geom {
                if let Some(coedges) = b.loop_coedges(f.outer_loop) {
                    for ce_id in coedges {
                        let ce = b.coedges.get(ce_id).unwrap();
                        let edge = b.edges.get(ce.edge).unwrap();
                        let p = b.vertices.get(edge.v_start).unwrap().point;
                        let local_p = t.frame.to_local_point(p);
                        let local_centerline_dir = Vec3::new(local_p.x, local_p.y, 0.0).normalize();
                        let local_centerline_pt = local_centerline_dir * t.major_radius;
                        let centerline_pt = t.frame.to_world_point(Point3::new(local_centerline_pt.x, local_centerline_pt.y, 0.0));
                        let outward_dir = (p - centerline_pt).normalize();
                        
                        let theta = local_p.y.atan2(local_p.x);
                        let phi_dir = local_p - Point3::new(local_centerline_pt.x, local_centerline_pt.y, 0.0);
                        let phi = phi_dir.z.atan2(local_centerline_dir.dot(phi_dir));
                        
                        let mut normal = t.normal_at(theta, phi);
                        if f.normal == FaceNormal::Reversed {
                            normal = normal.flip();
                        }
                        let dot = outward_dir.dot(normal.as_vec());
                        if dot < -0.1 {
                            n_inward += 1;
                        }
                    }
                }
            }
        }
    }
    n_inward
}

#[test]
fn test_user_step_file() {
    let path = "C:\\Users\\Dmytr\\OneDrive\\3-paper\\scaffold_brep.step";
    let contents = std::fs::read_to_string(path).expect("failed to read step file");
    println!("Step file read successfully, size={}", contents.len());
    
    let v = manifold_violations(&contents);
    println!("MANIFOLD VIOLATIONS: {}", v.len());
    for line in v.iter().take(20) {
        println!("  {line}");
    }
    
    let inward = validate_torus_normals(&contents);
    println!("INWARD TORUS NORMALS: {}", inward);
    
    match brep::read_step_to_brep(&contents) {
        Ok(brep) => {
            println!("BRep parsed successfully! vertices={}, edges={}, faces={}", 
                     brep.vertices.len(), brep.edges.len(), brep.faces.len());
            
            let mut torus_count = 0;
            for (fid, face) in &brep.faces {
                if let cadcore::topo::FaceGeom::Torus(torus) = &face.geom {
                    torus_count += 1;
                }
            }
            println!("Total Torus faces: {}", torus_count);
        }
        Err(e) => {
            println!("FAILED to parse STEP: {}", e);
        }
    }
}

