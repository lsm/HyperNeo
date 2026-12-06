fn git(args: &[&str]) -> Option<String> {
	let output = std::process::Command::new("git").args(args).output().ok()?;
	let text = String::from_utf8(output.stdout).ok()?.trim().to_string();
	(output.status.success() && !text.is_empty()).then_some(text)
}

fn stamp_build_commit() {
	println!("cargo:rerun-if-env-changed=HYPERNEO_BUILD_COMMIT");
	println!("cargo:rerun-if-env-changed=GITHUB_SHA");
	for path in ["HEAD", "packed-refs"].into_iter().filter_map(|name| git(&["rev-parse", "--git-path", name])) {
		println!("cargo:rerun-if-changed={path}");
	}
	if let Some(path) = git(&["symbolic-ref", "-q", "HEAD"]).and_then(|head| git(&["rev-parse", "--git-path", &head])) {
		println!("cargo:rerun-if-changed={path}");
	}
	let commit = ["HYPERNEO_BUILD_COMMIT", "GITHUB_SHA"]
		.into_iter()
		.find_map(|name| std::env::var(name).ok().filter(|value| !value.trim().is_empty()))
		.or_else(|| git(&["rev-parse", "HEAD"]))
		.unwrap_or_default();
	println!("cargo:rustc-env=HYPERNEO_BUILD_COMMIT={}", commit.trim());
}

fn main() {
	stamp_build_commit();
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
			"session-links",
			tauri_build::InlinedPlugin::new().commands(&["open"]),
		),
	)
	.expect("failed to build desktop application");
}
