fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        println!("cargo:rerun-if-changed=src/upload.m");
        cc::Build::new().file("src/upload.m").flag("-fobjc-arc").flag("-fblocks").compile("vf_upload");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=UIKit");
    }
    tauri_build::build();
}
