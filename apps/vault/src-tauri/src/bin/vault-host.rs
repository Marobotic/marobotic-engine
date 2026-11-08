// Native messaging host for the Vault browser extension (see bridge.rs). The installer registers it for
// Chrome, Edge and Brave; the browser starts it, and it only relays to the running Vault app.
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(vault_lib::bridge::run_host(&args));
}
