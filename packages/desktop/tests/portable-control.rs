#[path = "../src-tauri/src/desktop_worker.rs"]
mod worker;

#[tokio::main]
async fn main() {
    let root = std::path::PathBuf::from(std::env::args_os().nth(1).unwrap());
    if root == std::path::Path::new("__private-worker") {
        let dir = std::env::current_exe().unwrap().parent().unwrap().to_owned();
        if dir.join("input-mode").exists() {
            return hold_input(&dir);
        }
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

fn hold_input(dir: &std::path::Path) {
    use cua_driver_sdk::worker::{ChannelRequest, ChannelResponse};
    use serde_json::json;
    let stdin = std::io::stdin();
    loop {
        let mut line = String::new();
        if stdin.read_line(&mut line).unwrap() == 0 {
            return;
        }
        let req: ChannelRequest = serde_json::from_str(&line).unwrap();
        let result = match req.name.as_deref() {
            None => json!({"metadata":{"driver_version":"0.77.0"}}),
            Some("get_window_state") => {
                let args = req.arguments.unwrap();
                let mut field = json!({"element_token":"s00000001:1","role":"Edit","enabled":true,
                    "is_password":false,"frame":{"x":50,"y":80,"w":60,"h":20}});
                if args["include_screenshot"] != false {
                    field["screenshot_frame"] = json!({"x":0,"y":0,"w":60,"h":20});
                }
                json!({"structuredContent":{
                    "pid":args["pid"], "window_id":args["window_id"], "tree_markdown":"field",
                    "ui_tree_revision":1, "elements_complete":true,
                    "elements":[field], "request":args
                }})
            }
            Some("click") => {
                std::fs::File::create_new(dir.join("sent")).unwrap();
                assert_eq!(stdin.read_line(&mut line).unwrap(), 0);
                std::fs::File::create_new(dir.join("closed")).unwrap();
                return;
            }
            _ => panic!("unexpected driver call"),
        };
        let reply = ChannelResponse::ok(req.request_id, req.generation, result);
        println!("{}", serde_json::to_string(&reply).unwrap());
    }
}
