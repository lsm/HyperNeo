#[path = "../src-tauri/src/desktop_worker.rs"]
mod worker;

#[tokio::main]
async fn main() {
    let root = std::path::PathBuf::from(std::env::args_os().nth(1).unwrap());
    let control = worker::Control::setup(&root).await.unwrap();
    assert!(worker::Control::setup(&root).await.is_err());
    println!("ready");
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).unwrap();
    control.shutdown().await;
}
