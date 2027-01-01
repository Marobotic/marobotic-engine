fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        println!("cargo:rerun-if-changed=src/upload.m");
        println!("cargo:rerun-if-changed=src/screen.m");
        // test-server.txt is there only in the phone test on GitHub: Xcode passes no variables on to here
        println!("cargo:rerun-if-changed=test-server.txt");
        let base = std::fs::read_to_string("test-server.txt").unwrap_or_else(|_| "https://files.marobotic.dev".into());
        let base = base.trim();
        cc::Build::new().file("src/upload.m").file("src/screen.m").define("VF_BASE", format!("@\"{base}\"").as_str()).flag("-fobjc-arc").flag("-fblocks").compile("vf_upload");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=UIKit");
        println!("cargo:rustc-link-lib=framework=Security");
        println!("cargo:rustc-link-lib=framework=LocalAuthentication");
    }
    tauri_build::build();
}
