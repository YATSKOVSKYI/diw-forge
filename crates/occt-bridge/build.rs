/// Build script for occt-bridge.
///
/// 1.  Locates the OCCT installation (same prebuilt that cadrum uses).
/// 2.  Compiles cpp/occt_brep.cpp with the OCCT include path.
/// 3.  Emits `cargo:rustc-link-lib` directives for every required OCCT toolkit.
///
/// OCCT location resolution (first match wins):
///   a. `OCCT_ROOT` environment variable
///   b. `CADRUM_OCCT_ROOT` environment variable
///   c. `<cargo-target-dir>/cadrum-occt-v800-<target-triple>/`
///      (the directory where cadrum's own build.rs caches its prebuilt tarball)

use std::env;
use std::path::{Path, PathBuf};

/// OCCT toolkits required by our C++ code.
/// Must match (or be a subset of) what cadrum links so that no TK is missing.
const OCC_LIBS: &[&str] = &[
    "TKernel",
    "TKMath",
    "TKBRep",
    "TKTopAlgo",
    "TKPrim",    // BRepPrimAPI_MakeCylinder, MakeSphere
    "TKBO",      // BOPAlgo_Builder
    "TKBool",    // BRepAlgoAPI_Fuse (fallback)
    "TKShHealing", // ShapeFix_Shape, ShapeUpgrade_UnifySameDomain
    "TKGeomBase",
    "TKGeomAlgo",
    "TKG3d",
    "TKG2d",
    "TKXSBase",  // STEP base
    "TKDE",
    "TKDECascade",
    "TKDESTEP",  // STEPControl_Writer
    "TKMesh",
    "TKOffset",  // BRepOffsetAPI_MakePipeShell
    "TKFillet",  // BRepFilletAPI_MakeFillet
];

fn main() {
    println!("cargo:rerun-if-env-changed=OCCT_ROOT");
    println!("cargo:rerun-if-env-changed=CADRUM_OCCT_ROOT");
    println!("cargo:rerun-if-changed=cpp/occt_brep.h");
    println!("cargo:rerun-if-changed=cpp/occt_brep.cpp");

    let target = env::var("TARGET").unwrap();

    // ── 1. Locate OCCT ────────────────────────────────────────────────────────
    let occt_root = locate_occt(&target);

    let (inc_dir, lib_dir) = probe_occt_dirs(&occt_root).unwrap_or_else(|| {
        panic!(
            "occt-bridge: could not find OCCT include/lib dirs under {}.\n\
             Set OCCT_ROOT to your OCCT installation directory.",
            occt_root.display()
        )
    });

    eprintln!("occt-bridge: using OCCT include = {}", inc_dir.display());
    eprintln!("occt-bridge: using OCCT lib     = {}", lib_dir.display());

    // ── 2. Compile C++ wrapper ────────────────────────────────────────────────
    let mut build = cc::Build::new();
    build
        .file("cpp/occt_brep.cpp")
        .include(&inc_dir)
        .std("c++17")
        .define("_USE_MATH_DEFINES", None); // M_PI etc. on MSVC

    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if target_env == "msvc" {
        build
            .flag("/EHa")    // async (SEH) + C++ exceptions: lets catch(...) trap access violations
            .flag("/utf-8")  // source/execution charset
            .flag("/wd4244") // narrowing double→float (OCCT internals)
            .flag("/wd4267") // size_t narrowing
            .flag("/bigobj"); // many template instantiations
    } else {
        // MinGW / GCC / Clang
        build
            .flag("-fexceptions")
            .flag("-Wno-deprecated-declarations");
    }

    build.compile("occt_bridge_cpp");

    // ── 3. Link OCCT static libraries ────────────────────────────────────────
    println!("cargo:rustc-link-search=native={}", lib_dir.display());

    for lib in OCC_LIBS {
        println!("cargo:rustc-link-lib=static={}", lib);
    }

    // On Windows / MinGW we sometimes need extra runtime libs.
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        if target_env == "gnu" || target_env == "gnullvm" {
            println!("cargo:rustc-link-arg=-Wl,--allow-multiple-definition");
        }
    }
}

/// Find the OCCT root directory.
fn locate_occt(target: &str) -> PathBuf {
    // a. Explicit OCCT_ROOT
    if let Ok(r) = env::var("OCCT_ROOT") {
        let p = PathBuf::from(&r);
        if p.is_absolute() { return p; }
        return env::current_dir().unwrap().join(p);
    }
    // b. CADRUM_OCCT_ROOT (convenience alias)
    if let Ok(r) = env::var("CADRUM_OCCT_ROOT") {
        let p = PathBuf::from(&r);
        if p.is_absolute() { return p; }
        return env::current_dir().unwrap().join(p);
    }
    // c. Derive from OUT_DIR the same way cadrum does, so we reuse its cache.
    //    cadrum stores the prebuilt at:
    //      <cargo-target-dir>/cadrum-occt-v800-<triple>/
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    // OUT_DIR = <target-dir>[/<triple>]/<profile>/build/<pkg>-<hash>/out
    //   ancestors().nth(4) = <target-dir>[/<triple>]/<profile>
    //   If the triple dir exists (cross-compile), go one more level up.
    let above_profile = out_dir.ancestors().nth(4).expect("unexpected OUT_DIR layout");
    let target_dir = if above_profile.file_name().map_or(false, |n| n == target) {
        above_profile.parent().unwrap().to_path_buf()
    } else {
        above_profile.to_path_buf()
    };

    let cadrum_cache = target_dir.join(format!("cadrum-occt-v800-{}", target));
    eprintln!("occt-bridge: probing cadrum OCCT cache at {}", cadrum_cache.display());
    cadrum_cache
}

/// Return `Some((include_dir, lib_dir))` if both exist under `root`.
fn probe_occt_dirs(root: &Path) -> Option<(PathBuf, PathBuf)> {
    // Include candidates (in priority order)
    let inc_candidates = [
        root.join("inc"),
        root.join("include").join("opencascade"),
        root.join("include"),
    ];
    // Lib candidates
    let lib_candidates = [
        root.join("win64").join("vc14").join("lib"),
        root.join("win64").join("gcc").join("lib"),
        root.join("win64").join("clang").join("lib"),
        root.join("lib"),
    ];

    let inc = inc_candidates.iter().find(|p| p.exists())?.clone();
    let lib = lib_candidates.iter().find(|p| p.exists())?.clone();
    Some((inc, lib))
}
