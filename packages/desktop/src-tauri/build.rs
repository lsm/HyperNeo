#[path = "build_commit.rs"]
mod build_commit;

fn main() {
	build_commit::stamp_build_commit();
	if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
		println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
		println!("cargo:rerun-if-changed=src/desktop_permissions_hint.m");
		cc::Build::new()
			.file("src/desktop_permissions_hint.m")
			.flag("-fobjc-arc")
			.compile("desktop_permissions_hint");
		println!("cargo:rustc-link-lib=framework=AppKit");
		println!("cargo:rustc-link-lib=framework=CoreGraphics");
	}

	tauri_build::try_build(
		tauri_build::Attributes::new().plugin(
			"approval",
			tauri_build::InlinedPlugin::new().commands(&["confirm", "notify"]),
		).plugin(
			"session-links",
			tauri_build::InlinedPlugin::new().commands(&["open"]),
		),
	)
	.expect("failed to build desktop application");
}
