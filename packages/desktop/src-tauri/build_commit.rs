fn git(args: &[&str]) -> Option<String> {
    let output = std::process::Command::new("git").args(args).output().ok()?;
    let text = String::from_utf8(output.stdout).ok()?.trim().to_string();
    (output.status.success() && !text.is_empty()).then_some(text)
}

pub fn stamp_build_commit() {
    println!("cargo:rerun-if-env-changed=HYPERNEO_BUILD_COMMIT");
    println!("cargo:rerun-if-env-changed=GITHUB_SHA");
    for path in ["HEAD", "packed-refs"]
        .into_iter()
        .filter_map(|name| git(&["rev-parse", "--git-path", name]))
    {
        println!("cargo:rerun-if-changed={path}");
    }
    if let Some(path) = git(&["symbolic-ref", "-q", "HEAD"])
        .and_then(|head| git(&["rev-parse", "--git-path", &head]))
    {
        println!("cargo:rerun-if-changed={path}");
    }
    let commit = ["HYPERNEO_BUILD_COMMIT", "GITHUB_SHA"]
        .into_iter()
        .find_map(|name| {
            std::env::var(name)
                .ok()
                .filter(|value| !value.trim().is_empty())
        })
        .or_else(|| git(&["rev-parse", "HEAD"]))
        .unwrap_or_default();
    println!("cargo:rustc-env=HYPERNEO_BUILD_COMMIT={}", commit.trim());
}
