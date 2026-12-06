#[path = "../../src-tauri/build_commit.rs"]
mod build_commit;

fn main() {
    build_commit::stamp_build_commit();
    println!("cargo:rustc-link-arg-bins=-Wl,-rpath,/usr/lib/swift");
}
