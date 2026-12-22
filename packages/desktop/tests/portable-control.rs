#[path = "../src-tauri/src/desktop_worker.rs"]
mod worker;

#[tokio::main]
async fn main() {
    let root = std::path::PathBuf::from(std::env::args_os().nth(1).unwrap());
    if root == std::path::Path::new("__private-worker") {
        // Signal that dispatch holds the view lock, then withhold the startup reply.
        let mut line = String::new();
        std::io::stdin().read_line(&mut line).unwrap();
        std::fs::File::create_new(std::env::current_exe().unwrap().with_file_name("busy")).unwrap();
        std::io::stdin().read_line(&mut line).unwrap();
        return;
    }
    let control = worker::Control::setup(&root).await.unwrap();
    assert!(worker::Control::setup(&root).await.is_err());
    println!("ready");
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).unwrap();
    control.shutdown().await;
}
