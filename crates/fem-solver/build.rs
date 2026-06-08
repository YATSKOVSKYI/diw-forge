fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_FEATURE_CUDA").is_ok() {
        println!("cargo:rerun-if-changed=src/cuda_solver.cu");
        
        let mut builder = cc::Build::new();
        builder.cuda(true);
        builder.file("src/cuda_solver.cu");
        
        // Target Tesla V100 (compute capability 7.0)
        builder.flag("-arch=sm_70");
        builder.flag("-allow-unsupported-compiler");
        
        builder.compile("cuda_solver");
        
        if let Ok(cuda_path) = std::env::var("CUDA_PATH") {
            println!("cargo:rustc-link-search=native={}/lib/x64", cuda_path);
        } else {
            println!("cargo:rustc-link-search=native=C:/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v12.6/lib/x64");
            println!("cargo:rustc-link-search=native=C:/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v12.2/lib/x64");
        }
        println!("cargo:rustc-link-lib=dylib=cudart");
    }
}
