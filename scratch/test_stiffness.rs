use fem_solver::assemble::hex_unit_stiffness;

fn main() {
    let h = 0.5;
    let ke = hex_unit_stiffness(h);
    
    // Left nodes of the hex: 0, 3, 4, 7 (at x = 0)
    // Right nodes of the hex: 1, 2, 5, 6 (at x = h)
    let left = [0, 3, 4, 7];
    
    // Compute total current: sum_{a in left} sum_{b in left} Ke[a][b] * 1.0 + sum_{a in left} sum_{b in right} Ke[a][b] * 0.0
    // Actually, since V_left = 1.0, V_right = 0.0:
    // f_a = sum_{b=0..8} Ke[a][b] * V_b = sum_{b in left} Ke[a][b]
    // Total current I = sum_{a in left} f_a = sum_{a in left} sum_{b in left} Ke[a][b]
    let mut sum_left = 0.0;
    for &a in &left {
        for &b in &left {
            sum_left += ke[a][b];
        }
    }
    
    // Since conductivity sigma = 1, Ohm's law gives:
    // I = sigma * A / L = 1.0 * (h*h) / h = h
    println!("Sum left: {}", sum_left);
    println!("Expected (h): {}", h);
}
