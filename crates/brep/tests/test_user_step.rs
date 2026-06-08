use brep;

#[test]
fn test_user_step_file() {
    let path = "C:\\projects\\3DcadCore\\0.50mm-FEM-READY.stp";
    let contents = std::fs::read_to_string(path).expect("failed to read step file");
    println!("Step file read successfully, size={}", contents.len());
    
    match brep::read_step_to_brep(&contents) {
        Ok(brep) => {
            println!("BRep parsed successfully! vertices={}, edges={}, faces={}", 
                     brep.vertices.len(), brep.edges.len(), brep.faces.len());
            
            let mut torus_count = 0;
            let mut torus_fillet_count = 0;
            let mut torus_fallback_count = 0;
            
            for (fid, face) in &brep.faces {
                if let cadcore::topo::FaceGeom::Torus(torus) = &face.geom {
                    torus_count += 1;
                    
                    let mut circles_count = 0;
                    let mut process_loop = |lp_id, name: &str| {
                        println!("  Loop {:?} ({})", lp_id, name);
                        if let Some(coedges) = brep.loop_coedges(lp_id) {
                            println!("    Coedges count: {}", coedges.len());
                            for ce_id in coedges {
                                if let Some(ce) = brep.coedges.get(ce_id) {
                                    if let Some(edge) = brep.edges.get(ce.edge) {
                                        if let cadcore::topo::EdgeGeom::Circle(circ) = &edge.geom {
                                            circles_count += 1;
                                            let proj = torus.frame.z.dot_vec(circ.frame.origin - torus.frame.origin);
                                            let radial_vec = circ.frame.origin - torus.frame.origin - torus.frame.z.as_vec() * proj;
                                            let dist_to_axis = radial_vec.length();
                                            let z_dist = proj.abs();
                                            println!("      CoEdge {:?}, Edge {:?}: Circle radius={}, origin={:?}, normal={:?}, dist_to_axis_diff={}, z_dist={}",
                                                     ce_id, ce.edge, circ.radius, circ.frame.origin, circ.frame.z,
                                                     dist_to_axis - torus.major_radius, z_dist);
                                        } else {
                                            println!("      CoEdge {:?}, Edge {:?}: Non-circle geometry", ce_id, ce.edge);
                                        }
                                    }
                                }
                            }
                        } else {
                            println!("    loop_coedges returned None!");
                        }
                    };
                    process_loop(face.outer_loop, "outer");
                    for &lp_id in &face.inner_loops {
                        process_loop(lp_id, "inner");
                    }
                    
                    println!("Torus face #{:?} has {} circular edges. Origin={:?}, Z-axis={:?}, Major R={}, Minor R={}", 
                             fid, circles_count, torus.frame.origin, torus.frame.z, torus.major_radius, torus.minor_radius);
                }
            }
            
            println!("Total Torus faces: {}", torus_count);
            
            let meshes = brep::tessellate_brep(&brep);
            println!("Tessellation completed! meshes={}", meshes.len());
        }
        Err(e) => {
            panic!("FAILED to parse STEP: {}", e);
        }
    }
}
