fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        println!("cargo:rerun-if-changed=src/upload.m");
        println!("cargo:rerun-if-env-changed=VF_BASE");
        let base = std::env::var("VF_BASE").unwrap_or_else(|_| "https://files.marobotic.dev".into());
        cc::Build::new().file("src/upload.m").define("VF_BASE", format!("@\"{base}\"").as_str()).flag("-fobjc-arc").flag("-fblocks").compile("vf_upload");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=UIKit");
    }
    tauri_build::build();
}
