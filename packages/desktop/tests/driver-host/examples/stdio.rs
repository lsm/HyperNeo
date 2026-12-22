#[cfg(test)]
#[path = "../../../src-tauri/src/desktop_aim.rs"]
mod aim;
#[cfg(test)]
#[path = "../../../src-tauri/src/desktop_driver_channel.rs"]
mod channel;
#[cfg(test)]
#[path = "../../../src-tauri/src/desktop_commitment.rs"]
mod commitment;

#[cfg(test)]
#[tokio::main]
async fn main() {
    let binary = std::env::args_os().nth(1).unwrap();
    let home = tempfile::tempdir().unwrap();
    let mut worker = channel::Channel::open_stdio(
        std::path::Path::new(&binary),
        &[("HOME", home.path().to_str().unwrap()), ("DO_NOT_TRACK", "1")],
    )
    .await
    .unwrap();
    let metadata = worker.request("metadata", None).await.unwrap();
    assert_eq!(metadata["driver_version"], channel::DRIVER_VERSION);
    let reply = worker.request("shutdown", None).await.unwrap();
    assert_eq!(reply["shutdown"], true);
    worker.close().await.unwrap();
    println!("driver={} shutdown=true", channel::DRIVER_VERSION);
}

#[cfg(not(test))]
fn main() {
    panic!("Build the fixture with --cfg test");
}
