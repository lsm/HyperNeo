use super::super::{
    channel::Channel,
    commitment::{self, Input, Mode},
};
use super::{platform, Request};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    env, fs, io,
    os::windows::fs::MetadataExt,
    path::PathBuf,
    sync::Mutex,
    time::Duration,
};
use tokio::{sync::watch, time::{timeout, timeout_at, Instant}};
use windows_sys::Win32::{Foundation::CloseHandle, System::Threading::*, UI::WindowsAndMessaging::GetWindowThreadProcessId};

fn identity(args: &Value) -> Option<Value> {
    let pid = u32::try_from(args["pid"].as_u64()?).ok()?;
    if pid == std::process::id() {
        return None;
    }
    let birth = platform::birth(pid)?;
    let mut buf = vec![0u16; 32768];
    let mut len = buf.len() as u32;
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len);
        CloseHandle(handle);
        if ok == 0 {
            return None;
        }
        if let Some(window) = args.get("window_id") {
            let mut owner = 0;
            GetWindowThreadProcessId(window.as_u64()? as _, &mut owner);
            if owner != pid {
                return None;
            }
        }
    }
    let path = String::from_utf16(&buf[..len as usize]).ok()?;
    if path.eq_ignore_ascii_case(env::current_exe().ok()?.to_str()?) || platform::birth(pid)? != birth {
        return None;
    }
    Some(json!({"bundle_id":format!("windows.{pid}.{birth}"), "name":path,
        "instance":{"pid":pid},"window_id":args["window_id"]}))
}

#[derive(Default)]
struct Stops {
    ended: HashSet<String>,
    cancelled: HashMap<(String, String), Instant>,
}

struct ActiveInput {
    key: (String, String),
    todo: String,
    cancelled: bool,
}

struct InputOwner<'a> {
    active: &'a watch::Sender<Option<ActiveInput>>,
    driver: Option<Channel>,
}

impl Drop for InputOwner<'_> {
    fn drop(&mut self) {
        if let Some(driver) = self.driver.take() {
            // A close error or cancelled future still owes stop callers an exit.
            let active = self.active.clone();
            tokio::spawn(async move {
                driver.terminate().await;
                active.send_replace(None);
            });
        } else {
            self.active.send_replace(None);
        }
    }
}

pub(super) struct Desktop {
    root: PathBuf,
    stops: Mutex<Stops>,
    // Serialize input from revalidation through dispatch, never observations.
    dispatch: tokio::sync::Mutex<()>,
    input: watch::Sender<Option<ActiveInput>>,
    // Keep one recent target per worker, bounded to four desktop slots.
    views: Mutex<Vec<(Value, Value)>>,
}

impl Desktop {
    pub(super) fn new(root: PathBuf) -> Self {
        Self { root, stops: Mutex::default(), input: watch::Sender::default(), dispatch: tokio::sync::Mutex::default(), views: Mutex::default() }
    }

    // Use the same per-worker stop marker as desktop.status. Never follow a
    // junction or symlink into another directory to create a marker.
    fn marker(&self, worker: &str, create: bool) -> io::Result<PathBuf> {
        if !(1..=64).contains(&worker.len()) || !worker.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut dir = self.root.clone();
        for name in ["workers", worker] {
            dir.push(name);
            if create {
                if let Err(error) = fs::create_dir(&dir) {
                    if error.kind() != io::ErrorKind::AlreadyExists { return Err(error); }
                }
            }
            let meta = dir.symlink_metadata()?;
            if !meta.is_dir() || meta.file_attributes() & 0x400 != 0 {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
        }
        Ok(dir.join("stopped"))
    }

    fn stop(&self, worker: &str) -> io::Result<()> {
        let path = self.marker(worker, true)?;
        match fs::File::create_new(&path) {
            Ok(file) => file.sync_all(),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists && path.symlink_metadata()?.is_file() => Ok(()),
            Err(error) => Err(error),
        }
    }

    pub(super) fn cancel(&self, key: (String, String)) {
        let mut stops = self.stops.lock().unwrap();
        let now = Instant::now();
        stops.cancelled.retain(|_, until| *until > now);
        stops.cancelled.insert(key.clone(), now + Duration::from_secs(110));
        drop(stops);
        self.signal(|input| input.key == key);
    }

    fn signal(&self, matches: impl Fn(&ActiveInput) -> bool) {
        self.input.send_if_modified(|active| {
            let Some(input) = active.as_mut().filter(|input| matches(input)) else { return false };
            input.cancelled = true;
            true
        });
    }

    fn live(&self, req: &Request) -> bool {
        let marker = self.marker(&req.worker, false).and_then(|path| path.symlink_metadata());
        if !matches!(marker, Err(error) if error.kind() == io::ErrorKind::NotFound) {
            return false;
        }
        let stops = self.stops.lock().unwrap();
        let Some(todo) = &req.todo else {
            return false;
        };
        !todo.is_empty()
            && !stops.ended.contains(todo)
            && req.todos.as_ref().is_some_and(|ids| ids.contains(todo))
            && req
                .call_id
                .as_ref()
                .is_some_and(|id| !id.is_empty() && !stops.cancelled.contains_key(&(req.worker.clone(), id.clone())))
    }

    pub(super) async fn request(&self, req: Request) -> Value {
        let stopped = json!({"state":"stopped"});
        match req.action.as_str() {
            "endTodos" => {
                let mut stops = self.stops.lock().unwrap();
                stops.ended.extend(req.ended.iter().flatten().cloned());
                stops.ended.retain(|id| !req.todos.iter().flatten().any(|live| live == id));
            }
            "cancelTurn" => {
                for id in req.call_ids.iter().flatten() {
                    self.cancel((req.worker.clone(), id.clone()));
                }
            }
            "stop" => {
                if self.stop(&req.worker).is_err() {
                    return json!({"state":"stop_unconfirmed"});
                }
            }
            "status" | "closeEnded" => return stopped,
            "dispatch" | "resolve" => return self.route(&req).await,
            _ => return json!({"reason":"tool_not_allowed"}),
        }
        let revoked = |input: &ActiveInput| match req.action.as_str() {
            "endTodos" => req.ended.iter().flatten().any(|id| id == &input.todo)
                && !req.todos.iter().flatten().any(|id| id == &input.todo),
            "cancelTurn" => input.key.0 == req.worker
                && req.call_ids.iter().flatten().any(|id| id == &input.key.1),
            _ => input.key.0 == req.worker,
        };
        let mut input = self.input.subscribe();
        self.signal(revoked);
        let idle = input.wait_for(|active| !active.as_ref().is_some_and(revoked));
        if !matches!(timeout(Duration::from_secs(12), idle).await, Ok(Ok(_))) {
            return json!({"state":"stop_unconfirmed"});
        }
        // In-flight calls check live() before input and again before publishing a read.
        self.views.lock().unwrap().retain(|(scope, _)| {
            scope[0] != req.worker && !req.ended.iter().flatten().any(|id| scope[1] == *id)
        });
        stopped
    }

    async fn route(&self, req: &Request) -> Value {
        let mut reply = json!({"call_id":req.call_id,"decision":"refused","dispatched":false,"bundle_id":null,"class":null});
        let deadline = Instant::now() + Duration::from_secs(90);
        let mut run = async || -> Result<(), &'static str> {
            if req.action == "dispatch" && !self.live(req) {
                return Err("desktop_not_enabled");
            }
            let tool = req.tool.as_deref().ok_or("tool_not_allowed")?;
            let args = req.arguments.as_ref().ok_or("target_unverified")?;
            // Neo resolves the process before proposing a todo. This never launches it.
            if req.action == "resolve" && req.worker == "neo" && tool == "launch_app" {
                let pid = args["bundle_id"].as_str()
                    .and_then(|id| id.strip_prefix("windows."))
                    .and_then(|id| id.split_once('.'))
                    .and_then(|(pid, _)| pid.parse::<u32>().ok())
                    .ok_or("target_unverified")?;
                let mut app = identity(&json!({"pid":pid}))
                    .filter(|app| app["bundle_id"] == args["bundle_id"])
                    .ok_or("target_unverified")?;
                app["class"] = json!("launch");
                reply = json!({"call_id":req.call_id,"value":app});
                return Ok(());
            }
            let class = match tool {
                "list_windows" | "get_window_state" => "observe",
                "click" => "pointer",
                "type_text" => "keyboard",
                _ => return Err("tool_not_allowed"),
            };
            if tool != "list_windows" && !args["window_id"].is_u64() {
                return Err("target_unverified");
            }
            let list = tool == "list_windows";
            if !list || args.get("pid").is_some() {
                let mut app = identity(args).ok_or("target_unverified")?;
                app["class"] = json!(class);
                if req.action == "resolve" {
                    reply = json!({"call_id":req.call_id,"value":app});
                    return Ok(());
                }
                req.check_scope(&app["bundle_id"])?;
                reply["bundle_id"] = app["bundle_id"].clone();
            } else if req.action == "resolve" {
                return Err("target_unverified");
            }
            reply["class"] = json!(class);
            if tool == "click"
                && (args.get("action").is_some() || args.get("button").is_some_and(|button| button != "left"))
            {
                return Err("click_options_unsupported");
            }
            if tool == "get_window_state" && args.get("locate").is_some() {
                return Err("locate_unsupported");
            }
            // A fresh driver has no earlier snapshots for incremental reads.
            if tool == "get_window_state" && args.get("since").is_some() {
                return Err("since_unsupported");
            }
            let scope = json!([req.worker, req.todo, reply["bundle_id"], args["window_id"]]);
            let _dispatch;
            let previous = if class == "observe" {
                None
            } else {
                _dispatch = self.dispatch.try_lock().map_err(|_| "desktop_busy")?;
                let mut views = self.views.lock().unwrap();
                let index = views.iter().position(|(key, _)| *key == scope).ok_or("stale_revision")?;
                Some(views.remove(index).1)
            };
            let binary = env::current_exe().map_err(|_| "driver_error")?.with_file_name("cua-driver.exe");
            let system = env::var("SystemRoot").map_err(|_| "driver_error")?;
            let mut driver = Channel::open_stdio(
                &binary,
                &[("SystemRoot", &system), ("CUA_DRIVER_RS_TELEMETRY_ENABLED", "0"), ("CUA_DRIVER_RS_UPDATE_CHECK", "0")],
            )
            .await
            .map_err(|_| "driver_error")?;
            let matches = || identity(args).is_some_and(|app| app["bundle_id"] == scope[2]);

            let mut input = json!({"pid":args["pid"],"window_id":args["window_id"],"tree_format":"both"});
            if list {
                input = json!({});
            } else if let Some(before) = previous {
                if !self.live(req) || !matches() { return Err("target_mismatch"); }
                input["include_screenshot"] = json!(false);
                let read = driver.call("get_window_state", Some(input)).await.map_err(|_| "driver_error")?;
                if read["isError"] == true { return Err("target_unverified"); }
                input = checked_input(req, tool, args, &before, &read["structuredContent"])?;
            } else {
                for key in [
                    "tree_format", "max_elements", "session", "verbose", "include_screenshot",
                    "query", "max_depth", "timeout_ms", "max_image_dimension", "capture_mode",
                ] {
                    if let Some(value) = args.get(key) {
                        input[key] = value.clone();
                    }
                }
                if input["tree_format"] == "elements" {
                    input["include_screenshot"] = json!(false);
                }
            }
            if !self.live(req) {
                return Err("turn_stopped");
            }
            if !list && !matches() {
                return Err("target_mismatch");
            }
            let result = if class == "observe" {
                driver.call(tool, Some(input)).await
            } else {
                if self.input.borrow().is_some() { return Err("stop_unconfirmed"); }
                self.input.send_replace(Some(ActiveInput {
                    key: (req.worker.clone(), req.call_id.clone().ok_or("turn_stopped")?),
                    todo: req.todo.clone().ok_or("turn_stopped")?,
                    cancelled: false,
                }));
                let mut owner = InputOwner { active: &self.input, driver: Some(driver) };
                let worker = owner.driver.as_mut().unwrap();
                let mut cancel = self.input.subscribe();
                // A revocation before publication is covered by the final live check.
                if !self.live(req) {
                    return Err("turn_stopped");
                }
                reply["dispatched"] = json!(true);
                let result = tokio::select! {
                    biased;
                    _ = cancel.wait_for(|active| active.as_ref().is_some_and(|input| input.cancelled)) => Err("turn_stopped"),
                    result = timeout_at(deadline - Duration::from_secs(5), worker.call(tool, Some(input))) =>
                        result.map_err(|_| "desktop_timeout"),
                };
                worker.close().await.map_err(|_| "stop_unconfirmed")?;
                driver = owner.driver.take().unwrap();
                result?
            };
            reply["dispatched"] = json!(driver.sent);
            let mut body = result.map_err(|_| "driver_error")?;
            if !self.live(req) {
                return Err("turn_stopped");
            }
            if body["isError"] == true {
                return Err("driver_error");
            }
            let tree = &body["structuredContent"];
            if list {
                let windows: Vec<_> = tree["windows"]
                    .as_array()
                    .ok_or("driver_error")?
                    .iter()
                    .filter(|row| {
                        (args["pid"].is_null() || args["pid"] == row["pid"])
                            && identity(row).is_some_and(|app| req.check_scope(&app["bundle_id"]).is_ok())
                    })
                    .collect();
                let text = serde_json::to_string(&windows).unwrap();
                body = json!({"structuredContent":{"windows":windows},"content":[{"type":"text","text":text}]});
            } else if class == "observe" {
                if tree["pid"] != args["pid"] || tree["window_id"] != args["window_id"] || !matches() {
                    return Err("target_mismatch");
                }
                let mut views = self.views.lock().unwrap();
                if !self.live(req) { return Err("turn_stopped"); }
                views.retain(|(key, _)| key[0] != req.worker);
                if tree["tree_markdown"].is_string() && tree["elements"].is_array() {
                    if views.len() == 4 { views.remove(0); }
                    views.push((scope, tree.clone()));
                }
            }
            if driver.payment_shown {
                reply["payment_seen"] = json!(true);
            }
            reply["decision"] = json!("allowed");
            reply["reason"] = Value::Null;
            reply["structuredContent"] = body["structuredContent"].take();
            reply["content"] = body["content"].take();
            Ok(())
        };
        match timeout_at(deadline, run()).await {
            Ok(Ok(())) => {}
            Ok(Err(reason)) => reply["reason"] = json!(reason),
            Err(_) => reply["reason"] = json!("desktop_timeout"),
        }
        if req.action == "resolve" && reply.get("reason").is_some() {
            return json!({"call_id":req.call_id,"reason":reply["reason"]});
        }
        reply
    }
}

// Windows UIA publishes element indices, not the macOS locate operation. Only
// rebind an ordinary native edit field on an unchanged, complete window read.
fn checked_input(req: &Request, tool: &str, args: &Value, before: &Value, now: &Value) -> Result<Value, &'static str> {
    if !args["ui_tree_revision"].is_u64()
        || args["ui_tree_revision"] != before["ui_tree_revision"]
        || !args["element_token"].is_string()
        || !now["ui_tree_revision"].is_u64()
        || now["pid"] != args["pid"]
        || now["window_id"] != args["window_id"]
        || !now["tree_markdown"].is_string()
        || now["tree_markdown"] != before["tree_markdown"]
        || req.approved_card.is_some()
        || req.dispatch_by_ms.is_some()
    {
        return Err("stale_revision");
    }
    let old = before["elements"].as_array().ok_or("target_unverified")?;
    let fresh = now["elements"].as_array().ok_or("target_unverified")?;
    let index = old.iter().position(|row| row["element_token"] == args["element_token"]).ok_or("target_unverified")?;
    let field = fresh.get(index).ok_or("stale_revision")?;
    let mut expected = old[index].clone();
    // The tree-only reread omits screenshot pixels. Keep comparing the native screen frame.
    expected.as_object_mut().ok_or("target_unverified")?.remove("screenshot_frame");
    expected["element_token"] = field["element_token"].clone();
    if expected != *field
        || field["role"] != "Edit"
        || field["is_password"] != false
        || field["enabled"] != true
        || !field["element_token"].is_string()
        || field["in_web_content"] == true
        || [before, now]
            .iter()
            .any(|tree| tree["elements_complete"] != true || tree["degraded_reason"].is_string() || tree["truncated"] == true)
    {
        return Err("target_unverified");
    }
    if commitment::gate(&Input::Press(field), req.effect, Mode::Step, true, Some(now)).is_some() {
        return Err("action_needs_card");
    }
    let mut input = json!({
        "pid": args["pid"], "window_id": args["window_id"], "element_token": field["element_token"],
        "ui_tree_revision": now["ui_tree_revision"], "delivery_mode": "background"
    });
    if tool == "type_text" {
        let text = args["text"].as_str().ok_or("target_unverified")?;
        if text.chars().any(char::is_control)
            || text.contains(['\u{2028}', '\u{2029}'])
            || text.trim().bytes().all(|b| b.is_ascii_digit())
        {
            return Err("action_needs_card");
        }
        input["text"] = json!(text);
    }
    Ok(input)
}
