//! Shared test utilities for B-Rep / STEP manifold validation.
//!
//! Lifted from `two_layer_caps.rs` so the union golden tests and the cap tests
//! share one AP214 edge-sharing checker.

use std::collections::HashMap;

/// Parse `#OE = ORIENTED_EDGE('',*,*,#EC,.S.);` lines → map ec_id → [(oe_id, sense)].
pub fn oriented_edge_uses(step: &str) -> HashMap<usize, Vec<(usize, String)>> {
    let mut map: HashMap<usize, Vec<(usize, String)>> = HashMap::new();
    for line in step.lines() {
        if !line.contains("ORIENTED_EDGE") {
            continue;
        }
        let parts: Vec<&str> = line.split(',').collect();
        if parts.len() < 4 {
            continue;
        }
        let ec_part = parts[parts.len() - 2].trim();
        let sense_part = parts[parts.len() - 1].trim().trim_end_matches(';').to_string();
        let ec_id: usize = ec_part.trim_start_matches('#').parse().ok().unwrap_or(0);
        let oe_id_str = line
            .trim()
            .split('=')
            .next()
            .unwrap_or("")
            .trim()
            .trim_start_matches('#');
        let oe_id: usize = oe_id_str.parse().ok().unwrap_or(0);
        if ec_id > 0 && oe_id > 0 {
            map.entry(ec_id).or_default().push((oe_id, sense_part));
        }
    }
    map
}

/// Return the list of AP214 edge-sharing violations in `step`.
///
/// Every `EDGE_CURVE` in a `CLOSED_SHELL` must be referenced by exactly two
/// `ORIENTED_EDGE`s with opposite senses (one `.T.`, one `.F.`).  An empty
/// result means the shell is manifold.
pub fn manifold_violations(step: &str) -> Vec<String> {
    let uses = oriented_edge_uses(step);
    let mut violations = Vec::new();
    for (ec_id, refs) in &uses {
        let ec_line = format!("#{ec_id} = EDGE_CURVE");
        if !step.contains(&ec_line) {
            continue;
        }
        if refs.len() != 2 {
            violations.push(format!(
                "EC#{ec_id} used {} times (want 2): {:?}",
                refs.len(),
                refs
            ));
            continue;
        }
        let t = refs.iter().filter(|(_, s)| s.contains(".T.")).count();
        let f = refs.iter().filter(|(_, s)| s.contains(".F.")).count();
        if t != 1 || f != 1 {
            violations.push(format!(
                "EC#{ec_id} senses {:?} (want one .T. one .F.)",
                refs.iter().map(|(_, s)| s).collect::<Vec<_>>()
            ));
        }
    }
    violations.sort();
    violations
}
