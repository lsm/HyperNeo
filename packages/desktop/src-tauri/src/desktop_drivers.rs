#[path = "desktop_action_guard.rs"]
mod action_guard;
#[path = "desktop_aim.rs"]
mod aim;
#[path = "desktop_clipboard.rs"]
mod clipboard;
#[path = "desktop_commitment.rs"]
mod commitment;
#[path = "desktop_daemon_peer.rs"]
mod peer;
pub(crate) use peer::wait_unreaped;
#[path = "desktop_driver_channel.rs"]
mod channel;
pub(crate) use channel::spawn_lock;
#[path = "desktop_delivery.rs"]
mod delivery;
#[path = "desktop_desk.rs"]
mod desk;
#[path = "desktop_grants.rs"]
mod grants;
#[path = "desktop_leases.rs"]
mod leases;
#[path = "locked_use.rs"]
mod locked_use;
#[path = "desktop_driver_record.rs"]
mod record;
#[path = "desktop_tabs.rs"]
mod tabs;
#[path = "desktop_target.rs"]
mod target;
#[path = "desktop_host.rs"]
mod host;
use host::{Request, CONTROL_READ};
use locked_use::Call;
use serde_json::{json, Value};
#[cfg(test)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions, TryLockError},
    os::fd::AsRawFd,
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};
use tabs::profile;
use tempfile::TempDir;
use tokio::{
    net::UnixListener,
    process::Command,
    sync::{watch, Mutex, OwnedMutexGuard},
    task::JoinHandle,
    time::{timeout, timeout_at, Instant},
};

pub(crate) async fn owner_answer<F: std::future::Future<Output = &'static str>>(
    deadline: Instant,
    answer: F,
) -> &'static str {
    timeout_at(deadline, answer)
        .await
        .unwrap_or("waiting_for_owner")
}

#[cfg(test)]
static FAIL_NEXT_ACCEPT: AtomicBool = AtomicBool::new(false);
#[cfg(test)]
static LATCH_ON_RESPONSE: AtomicBool = AtomicBool::new(false);
#[cfg(test)]
static FAIL_START_CLEANUP: AtomicBool = AtomicBool::new(false);
#[cfg(test)]
static FAIL_RETIRE: AtomicBool = AtomicBool::new(false);
#[cfg(test)]
pub(crate) fn inject_accept_failure() {
    FAIL_NEXT_ACCEPT.store(true, Ordering::Relaxed);
}

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
const HOST_FEATURES: &[&str] = &["targetVisible", "approvedCardView", "paymentFacts", "paymentRead", "commitmentGate", "endTodos", "workerPays"];
/// Where the host keeps the todos the daemon ended, so a restarted host still refuses their calls.
const ENDED_TODOS: &str = "ended-todos.json";
/// Each call's stop signal, kept until its expiry, and the todo it works for.
type CallSignals = BTreeMap<(String, String), (Instant, watch::Sender<bool>, String)>;

/// Stops a call, also one whose connection has not registered yet.
fn revoke(calls: &mut CallSignals, key: (String, String), now: Instant) {
    let (until, signal, _) = calls
        .entry(key)
        .or_insert_with(|| (now, watch::Sender::default(), String::new()));
    *until = now + CONTROL_READ;
    signal.send_replace(true);
}

// An unfiltered listing names every app's windows; keep only the todo's approved apps.
fn scoped_windows(mut body: Value, apps: &[String], system_dialog: bool) -> Value {
    let mut owners = BTreeMap::new();
    let mut allowed = |pid: i64| {
        *owners.entry(pid).or_insert_with(|| {
            target::resolve("list_windows", &json!({ "pid": pid }), None)["value"]["bundle_id"]
                .as_str()
                .is_some_and(|bundle| apps.iter().any(|app| app.eq_ignore_ascii_case(bundle)))
        })
    };
    let windows: Vec<Value> = body["structuredContent"]["windows"]
        .as_array()
        .map(|all| {
            all.iter()
                .filter(|window| window["pid"].as_i64().is_some_and(&mut allowed))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    let notice = system_dialog.then(|| {
        "A macOS dialog is visible. If it blocks this task, report it to Neo for human help."
            .to_owned()
    });
    let text = windows
        .iter()
        .map(|window| {
            format!(
                "- {} (pid {}) \"{}\" [window_id: {}]",
                window["app_name"].as_str().unwrap_or_default(),
                window["pid"],
                window["title"].as_str().unwrap_or_default(),
                window["window_id"]
            )
        })
        .chain(notice)
        .collect::<Vec<_>>()
        .join("\n");
    body["structuredContent"] = json!({ "windows": windows });
    body["content"] = json!([{ "type": "text", "text": text }]);
    body
}
const LEASE_POLL: Duration = Duration::from_millis(200);
/// How long raising a hidden window may take before its read, so the read keeps its budget.
const RAISE_WAIT: Duration = Duration::from_secs(3);
/// Call budgets a queued call may wait past its own deadline, so with the call itself it
/// stays inside the daemon's 105 s timeout.
const QUEUE_WAITS: u32 = 2;
struct Worker {
    channel: channel::Channel,
    _directory: TempDir,
    /// The last screenshot frame for each driver session and window.
    frames: BTreeMap<(String, u64), aim::Frame>,
    shots: BTreeMap<(String, u64), aim::Shot>,
    views: BTreeMap<u64, (Value, Value)>,
    /// Per window, the last snapshot whose rows the worker was shown.
    shown: BTreeMap<u64, Value>,
    approval: Option<Value>,
}

impl Worker {
    fn frame(&self, args: &Value) -> Option<aim::Frame> {
        let window = args["window_id"].as_u64()?;
        let session = args["session"].as_str().unwrap_or_default();
        self.frames.get(&(session.to_owned(), window)).copied()
    }

    fn driver_call<'a>(&self, tool: &'a str, args: &Value) -> Option<(&'a str, Value)> {
        let session = args["session"].as_str().unwrap_or_default();
        let window = args["window_id"].as_u64();
        let shot = window.and_then(|window| self.shots.get(&(session.to_owned(), window)));
        aim::driver_call(tool, args, shot.copied())
    }
}
/// The input tools the bundled driver adds to the host's own, as its package lists them.
fn driver_tools(binary: &Path) -> Vec<Value> {
    let Some(contents) = binary.parent().and_then(Path::parent) else {
        return Vec::new();
    };
    let path = contents.join("Resources/cua-driver-tools.json");
    match std::fs::read(&path).map(|bytes| serde_json::from_slice(&bytes)) {
        Ok(Ok(tools)) => tools,
        Ok(Err(error)) => {
            log::warn!("Invalid driver tool list: {error}");
            Vec::new()
        }
        Err(_) => Vec::new(),
    }
}
struct Drivers {
    workers: Mutex<BTreeMap<String, Arc<Mutex<Option<Worker>>>>>,
    calls: StdMutex<CallSignals>,
    binary: PathBuf,
    tools: Vec<Value>,
    verification_path: String,
    records: PathBuf,
    machine: File,
    descriptor: PathBuf,
    sidecar: peer::ChildSlot,
    desktop_ready: Arc<dyn Fn() -> bool + Send + Sync>,
    show_setup: Arc<dyn Fn() + Send + Sync>,
    leases: StdMutex<leases::Leases>,
    desk: StdMutex<desk::Desk>,
    clipboard_counts: StdMutex<BTreeMap<String, isize>>,
    foreground: Arc<Mutex<()>>,
    /// The foreground lock, owned by the worker using it rather than by its request, so a
    /// cancelled request cannot drop it; a held worker keeps it until retired.
    foreground_owner: StdMutex<BTreeMap<String, OwnedMutexGuard<()>>>,
    /// Set first at shutdown: no request may start a driver or send input after it.
    closing: std::sync::atomic::AtomicBool,
    /// Workers whose driver shutdown failed; they get no input until Stop confirms it.
    unconfirmed: StdMutex<std::collections::BTreeSet<String>>,
    /// The one owner of this Mac's Locked Use state.
    locked: locked_use::Gatekeeper,
    /// Todos that dispatched since the last closeEnded, and the lock that runs one at a time.
    dispatched: StdMutex<tabs::Dispatched>,
    sweep: Mutex<()>,
    /// Todos the daemon ended; their calls stop, until the daemon lists them live again.
    ended: StdMutex<std::collections::BTreeSet<String>>,
}
/// Settles a dispatch's leases and gives back its foreground lock when it ends, unless its
/// worker is held.
struct Settle<'a> {
    drivers: &'a Drivers,
    worker: &'a str,
}
impl Drop for Settle<'_> {
    fn drop(&mut self) {
        if !self
            .drivers
            .unconfirmed
            .lock()
            .unwrap()
            .contains(self.worker)
        {
            self.drivers.leases.lock().unwrap().settle(self.worker);
            self.drivers
                .foreground_owner
                .lock()
                .unwrap()
                .remove(self.worker);
        }
    }
}
pub(crate) struct Control {
    drivers: Arc<Drivers>,
    task: StdMutex<Option<JoinHandle<()>>>,
    socket: PathBuf,
    lock: File,
}

/// The guardian ships as its own helper app so privacy settings show its name and icon.
pub(crate) fn revoke_all_app_access() -> std::result::Result<(), String> {
    grants::revoke_all()
}

pub(crate) fn locked_use_guardian(driver: &Path) -> PathBuf {
    driver
        .parent()
        .and_then(Path::parent)
        .unwrap_or(Path::new(""))
        .join("Helpers/HyperNeo Locked Use.app/Contents/MacOS/hyperneo-locked-use")
}

impl Control {
    pub(crate) async fn setup(
        base: Option<PathBuf>,
        binary: std::io::Result<PathBuf>,
        verification_path: String,
        sidecar: peer::ChildSlot,
        desktop_ready: Arc<dyn Fn() -> bool + Send + Sync>,
        show_setup: Arc<dyn Fn() + Send + Sync>,
    ) -> Option<Self> {
        let (Some(base), Ok(binary)) = (base, binary) else {
            log::warn!("Desktop control unavailable: startup paths unavailable");
            return None;
        };
        match Self::bind(
            base,
            binary,
            verification_path,
            sidecar,
            desktop_ready,
            show_setup,
        )
        .await
        {
            Ok(control) => control,
            Err(error) => {
                log::warn!("Desktop control unavailable: {error}");
                None
            }
        }
    }
    async fn bind(
        base: PathBuf,
        binary: PathBuf,
        verification_path: String,
        sidecar: peer::ChildSlot,
        desktop_ready: Arc<dyn Fn() -> bool + Send + Sync>,
        show_setup: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<Option<Self>> {
        let directory = base.join("desktop");
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&directory)?;
        let metadata = directory.symlink_metadata()?;
        if !metadata.is_dir()
            || metadata.mode() & 0o777 != 0o700
            || metadata.uid() != unsafe { libc::geteuid() }
        {
            return Err(
                "Desktop control directory must be owned by this user and mode 0700".into(),
            );
        }
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .mode(0o600)
            .open(directory.join("control.lock"))?;
        if unsafe {
            libc::flock(
                std::os::fd::AsRawFd::as_raw_fd(&lock),
                libc::LOCK_EX | libc::LOCK_NB,
            )
        } != 0
        {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::WouldBlock {
                return Ok(None);
            }
            return Err(error.into());
        }
        #[cfg(not(test))]
        let path = PathBuf::from("/private/tmp/io.hyperneo.desktop.lock");
        #[cfg(test)]
        let path = PathBuf::from(std::env::var_os("HOME").unwrap()).join("machine.lock");
        if !path.try_exists()? {
            // Set permissions before publishing, without changing the process umask
            // or replacing the inode another host may already have locked.
            let pending = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
            pending
                .as_file()
                .set_permissions(std::fs::Permissions::from_mode(0o644))?;
            if let Err(error) = pending.persist_noclobber(&path) {
                if error.error.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(error.error.into());
                }
            }
        }
        let machine = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        if !machine.metadata()?.is_file() {
            return Err("Invalid Desktop host lock".into());
        }
        // The directory lock excludes a live host here. Its orphaned drivers may
        // still hold the machine lock, so retire them before claiming it.
        record::retire_leftovers(&directory).await?;
        let unclean_marker = lock.metadata()?.len() != 0;
        // During crash recovery the PID can disappear before the inherited lock is released.
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            match machine.try_lock() {
                Ok(()) => break,
                Err(TryLockError::WouldBlock) if unclean_marker && Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(error) => return Err(error.into()),
            }
        }
        lock.set_len(1)?;
        lock.sync_data()?;
        let socket = directory.join("control.sock");
        let leftover_socket = match socket.symlink_metadata() {
            Ok(metadata) => {
                if !metadata.file_type().is_socket() {
                    return Err("Invalid Desktop control endpoint".into());
                }
                std::fs::remove_file(&socket)?;
                true
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
            Err(error) => return Err(error.into()),
        };
        let previous_unclean = unclean_marker || leftover_socket;
        if previous_unclean {
            log::info!("Locked Use suppressed at startup: unclean_marker={unclean_marker} leftover_socket={leftover_socket}");
        }
        let listener = UnixListener::bind(&socket)?;
        let workers = directory.join("workers");
        #[cfg(not(test))]
        let probes = Some((
            target::screen_lock_state as fn() -> Option<bool>,
            delivery::seconds_since_input as fn() -> f64,
        ));
        #[cfg(test)]
        let probes = std::env::var_os("FIXTURE_LOCKED_LAUNCH").map(|_| {
            ((|| Some(true)) as fn() -> Option<bool>, (|| std::env::var("FIXTURE_LOCKED_LAUNCH").ok().and_then(|idle| idle.parse().ok()).unwrap_or(0.0)) as fn() -> f64)
        });
        let (locked, gatekeeper) = locked_use::Gatekeeper::new(
            locked_use_guardian(&binary),
            move |worker| record::ensure_enabled(&workers.join(worker)).is_ok(),
            probes,
            previous_unclean,
        );
        tokio::spawn(gatekeeper);
        let ended = match std::fs::read(directory.join(ENDED_TODOS)) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Default::default(),
            Err(error) => return Err(error.into()),
        };
        let drivers = Arc::new(Drivers {
            workers: Mutex::new(BTreeMap::new()),
            calls: StdMutex::default(),
            tools: driver_tools(&binary),
            binary: binary.clone(),
            verification_path,
            descriptor: base.join("runtime.json"),
            records: directory,
            machine,
            sidecar,
            desktop_ready,
            show_setup,
            leases: StdMutex::default(),
            desk: StdMutex::default(),
            clipboard_counts: StdMutex::default(),
            foreground: Arc::default(),
            foreground_owner: StdMutex::default(),
            closing: Default::default(),
            unconfirmed: StdMutex::default(),
            locked,
            dispatched: StdMutex::default(),
            sweep: Mutex::new(()),
            ended: StdMutex::new(ended),
        });
        let task = tokio::spawn(host::serve(drivers.clone(), async move || {
            #[cfg(test)]
            if FAIL_NEXT_ACCEPT.swap(false, Ordering::Relaxed) {
                return Err(std::io::ErrorKind::ConnectionAborted.into());
            }
            listener.accept().await.map(|(stream, _)| stream)
        }));
        Ok(Some(Self {
            drivers,
            task: StdMutex::new(Some(task)),
            socket,
            lock,
        }))
    }
    pub(crate) async fn shutdown(&self) {
        // Close admission, then hold every worker, then cancel requests: a cancelled request
        // can neither settle leases nor drop the foreground lock, and only a confirmed
        // retirement releases a worker.
        self.drivers
            .closing
            .store(true, std::sync::atomic::Ordering::SeqCst);
        for id in self.drivers.workers.lock().await.keys() {
            self.drivers.hold(id);
        }
        let task = self.task.lock().unwrap().take();
        if let Some(task) = task {
            task.abort();
            let _ = task.await;
        }
        let slots: Vec<_> = self
            .drivers
            .workers
            .lock()
            .await
            .iter()
            .map(|(id, slot)| (id.clone(), slot.clone()))
            .collect();
        let mut clean = true;
        for (id, slot) in slots {
            if let Err(error) = self.drivers.retire(&id, &mut *slot.lock().await).await {
                log::error!("Driver shutdown failed: {error}");
                clean = false;
            }
        }
        let guardian_released = self.drivers.locked.shutdown().await;
        let socket_removed = match std::fs::remove_file(&self.socket) {
            Ok(()) => true,
            Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        };
        if clean && socket_removed && guardian_released {
            if let Err(error) = self.lock.set_len(0).and_then(|()| self.lock.sync_data()) {
                log::error!("Could not record clean Desktop shutdown: {error}");
            }
        }
    }
}
impl Drop for Control {
    fn drop(&mut self) {
        if let Some(task) = self.task.get_mut().unwrap().take() {
            task.abort();
        }
        let _ = std::fs::remove_file(&self.socket);
    }
}

fn peer_pid(stream: &tokio::net::UnixStream) -> Option<u32> {
    let mut pid: libc::pid_t = 0;
    let mut length = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    let read = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEEREPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut length,
        )
    };
    (read == 0 && pid > 1).then_some(pid as u32)
}

impl host::Handler<tokio::net::UnixStream> for Drivers {
    fn admit(&self, stream: &tokio::net::UnixStream) -> bool {
        peer_pid(stream).is_some_and(|pid| self.authorized(pid))
    }

    async fn request(&self, request: Request, read_by: Instant) -> Result<Value> {
        Drivers::request(self, request, read_by).await
    }

    fn disconnected(&self, key: (String, String)) {
        revoke(&mut self.calls.lock().unwrap(), key, Instant::now());
    }
}

impl Drivers {
    fn authorized(&self, peer: u32) -> bool {
        host::authorized(peer, &self.sidecar, &self.descriptor, |pid| {
            record::identity(pid).ok().map(|process| process.seconds)
        })
    }

    async fn request(&self, request: Request, read_by: Instant) -> Result<Value> {
        #[cfg(test)]
        let deadline = if request
            .arguments
            .as_ref()
            .is_some_and(|args| args["fixture_deadline"] == true)
        {
            Instant::now() + Duration::from_millis(300)
        } else {
            Instant::now() + Duration::from_secs(20)
        };
        #[cfg(not(test))]
        let deadline = Instant::now() + Duration::from_secs(20);
        let call_budget = deadline - Instant::now();
        let dispatch_by = request.dispatch_by_ms.map(|ms| {
            let now = Instant::now();
            let elapsed = std::time::SystemTime::UNIX_EPOCH
                .elapsed()
                .unwrap_or(Duration::MAX);
            now + Duration::from_millis(ms)
                .saturating_sub(elapsed)
                .min(call_budget)
        });
        if matches!(request.action.as_str(), "start" | "dispatch")
            && self.closing.load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err("Desktop host is shutting down".into());
        }
        if request.action == "build" {
            return Ok(json!({
                "version": env!("CARGO_PKG_VERSION"),
                "driverVersion": channel::DRIVER_VERSION,
                "commit": option_env!("HYPERNEO_BUILD_COMMIT"),
                "features": HOST_FEATURES,
                "driverTools": self.tools,
            }));
        }
        if request.action == "endTodos" {
            let ended = request.ended.as_deref().ok_or("Missing ended desktop todos")?;
            let live = request.todos.as_deref().ok_or("Missing live desktop todos")?;
            return self.end_todos(ended, live);
        }
        if request.action == "closeEnded" {
            let live = request.todos.as_deref().ok_or("Missing live desktop todos")?;
            return self.close_ended(live).await;
        }
        if let Some(todo) = request
            .todo
            .as_deref()
            .filter(|_| request.action == "dispatch")
        {
            self.dispatched.lock().unwrap().note(todo);
        }
        if request.worker.is_empty()
            || request.worker.len() > 64
            || !request
                .worker
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err("Invalid worker identifier".into());
        }
        let mut call = {
            let mut calls = self.calls.lock().unwrap();
            let now = Instant::now();
            if now >= read_by {
                return Err("Desktop request expired before admission".into());
            }
            calls.retain(|_, (until, signal, _)| *until > now || signal.receiver_count() != 0);
            if let Some(ids) = &request.call_ids {
                if request.action != "cancelTurn" {
                    return Err("callIds are only valid for cancelTurn".into());
                }
                // Dispatch connections were opened before the stop. Keep early revocations
                // until those connections either register their call or expire at admission.
                for id in ids {
                    revoke(&mut calls, (request.worker.clone(), id.clone()), now);
                }
            }
            request
                .call_id
                .as_ref()
                .filter(|_| request.action == "dispatch")
                .map(|id| {
                    let (_, signal, todo) = calls
                        .entry((request.worker.clone(), id.clone()))
                        .or_insert_with(|| (now, watch::Sender::default(), String::new()));
                    *todo = request.todo.clone().unwrap_or_default();
                    if self.ended.lock().unwrap().contains(todo.as_str()) {
                        signal.send_replace(true);
                    }
                    Call(signal.subscribe())
                })
        };
        if request.action == "cancelTurn" {
            return if request.call_ids.is_some() && self.locked.cancel_turn(&request.worker).await {
                Ok(json!({"state": "stopped"}))
            } else {
                Err("Desktop turn stop could not be confirmed".into())
            };
        }
        #[cfg(test)]
        if request.action == "fixture-fail-start-cleanup" {
            FAIL_START_CLEANUP.store(true, Ordering::Relaxed);
            return Ok(json!({"armed": true}));
        }
        #[cfg(test)]
        if request.action == "fixture-fail-retire" {
            FAIL_RETIRE.store(true, Ordering::Relaxed);
            return Ok(json!({"armed": true}));
        }
        #[cfg(test)]
        if request.action == "fixture-latch-on-response" {
            LATCH_ON_RESPONSE.store(true, Ordering::Relaxed);
            return Ok(json!({"armed": true}));
        }
        #[cfg(test)]
        if request.action == "fixture-dialog" {
            if let Some(mode) = request.tool.as_deref() {
                grants::FIXTURE_DIALOG.lock().unwrap().0 = match mode {
                    "allow" => "allow",
                    "hold" => "hold",
                    "panic" => "panic",
                    "real" => "real",
                    "mock-allow" => "mock-allow",
                    "mock-allow-all" => "mock-allow-all",
                    "mock-deny" => "mock-deny",
                    "mock-hold" => "mock-hold",
                    _ => "deny",
                };
                grants::ASKS.lock().unwrap().1.clear();
            }
            return Ok(json!({"dialogs": grants::FIXTURE_DIALOG.lock().unwrap().1}));
        }
        #[cfg(test)]
        if request.action == "fixture-dialog-texts" {
            return Ok(json!({"texts": grants::dialog_texts()}));
        }
        #[cfg(test)]
        if request.action == "fixture-dialog-buttons" {
            let bundle = request
                .tool
                .unwrap_or_else(|| "com.apple.calculator".to_owned());
            return Ok(json!({"buttons": grants::dialog_buttons(bundle)}));
        }
        #[cfg(test)]
        if request.action == "fixture-slots" {
            let slots = self.workers.lock().await;
            return Ok(
                json!({"count": slots.len(), "references": slots.get(&request.worker).map(Arc::strong_count).unwrap_or(0)}),
            );
        }
        if matches!(
            request.action.as_str(),
            "resolve" | "fixture-target" | "fixture-grant" | "fixture-revoke" | "fixture-admit"
        ) {
            let tool = request.tool.as_deref().unwrap_or_default();
            let arguments = request.arguments.unwrap_or(Value::Null);
            let mut result = self.resolve(tool, &arguments, request.instance.as_ref());
            let value = &result["value"];
            let tuple =
                [&value["bundle_id"], &value["requirement"], &value["class"]].map(Value::as_str);
            if let [Some(bundle), Some(requirement), Some(class)] = tuple {
                match request.action.as_str() {
                    "resolve" if bundle == "io.hyperneo.app" => {
                        result = json!({"reason": "app_not_grantable", "class": class, "bundle_id": bundle});
                    }
                    "resolve" => {
                        if let Err(reason) = grants::check(bundle, requirement, class) {
                            let reason = if reason == "app_action_not_authorized" {
                                let (bundle, requirement, class) =
                                    (bundle.to_owned(), requirement.to_owned(), class.to_owned());
                                owner_answer(deadline, async move {
                                    tokio::task::spawn_blocking(move || {
                                        grants::ask_owner(&bundle, &requirement, &class)
                                    })
                                    .await
                                    .unwrap_or("guards_unavailable")
                                })
                                .await
                            } else {
                                reason
                            };
                            if reason != "allowed" {
                                result =
                                    json!({"reason": reason, "class": class, "bundle_id": bundle});
                            }
                        }
                    }
                    #[cfg(test)]
                    "fixture-grant" | "fixture-revoke" => grants::record(
                        bundle,
                        requirement,
                        class,
                        request.action == "fixture-grant",
                    )?,
                    #[cfg(test)]
                    "fixture-admit" => grants::admit(bundle, requirement, class),
                    #[cfg(test)]
                    "fixture-target" => {}
                    _ => return Err("Unknown Desktop control action".into()),
                }
            } else if request.action != "resolve" && !cfg!(test) {
                return Err("Unknown Desktop control action".into());
            }
            result["call_id"] = json!(request.call_id);
            return Ok(result);
        }
        let call_id = json!(request.call_id);
        let finish =
            move |app: Value, class: Value, decision: &str, reason: Value, dispatched: bool| {
                let mut reply = json!({"call_id": call_id, "bundle_id": app, "class": class,
                    "decision": decision, "reason": reason, "dispatched": dispatched});
                if reason == action_guard::TARGET_READ_INCOMPLETE {
                    reply["content"] = json!([{"type": "text", "text":
                        "The accessibility read was incomplete. Read the window again and retry once with a fresh element token. If the same refusal returns, report the blocker to Neo and ask the human to press the control."
                    }]);
                }
                reply
            };
        let mut bundle = Value::Null;
        let mut class = Value::Null;
        let mut observed = Value::Null;
        let stopped = || {
            finish(
                json!(null),
                json!(null),
                "refused",
                json!("turn_stopped"),
                false,
            )
        };
        let mut request = request;
        let mut chrome = None;
        let mut page = None;
        if request.action == "dispatch" && request.tool.as_deref() == Some("open_tab") {
            page = request
                .arguments
                .as_ref()
                .and_then(|args| args.get("url").cloned());
            let web = |url: &Value| url.as_str().is_some_and(tabs::web_address);
            let reason = match tabs::chrome_pids()[..] {
                _ if !page.as_ref().is_none_or(web) => Some("invalid_url"),
                [pid] => {
                    chrome = Some(pid);
                    request.arguments = Some(json!({"pid": pid}));
                    None
                }
                [] => Some("app_not_running"),
                _ => Some("target_mismatch"),
            };
            if let Some(reason) = reason {
                return Ok(finish(
                    Value::Null,
                    json!("keyboard"),
                    "refused",
                    json!(reason),
                    false,
                ));
            }
        }
        let unscoped_windows = request.action == "dispatch"
            && request.tool.as_deref() == Some("list_windows")
            && request
                .arguments
                .as_ref()
                .is_none_or(|args| args["pid"].is_null() && args["app"].is_null());
        if request.action == "dispatch"
            && record::ensure_enabled(&self.records.join("workers").join(&request.worker)).is_err()
        {
            return Err("Desktop worker is stopped".into());
        }
        #[cfg(not(test))]
        let screen_locked = target::screen_locked;
        #[cfg(test)]
        let screen_locked = {
            let locked = request
                .arguments
                .as_ref()
                .is_some_and(|args| args["fixture_screen_locked"] == true);
            move || locked
        };
        let _seat;
        if request.action == "dispatch" {
            let todo = request.todo.as_deref().unwrap_or_default();
            let todos = request.todos.as_deref().unwrap_or_default();
            if todo.is_empty() || !todos.iter().any(|live| live == todo) || Call::stopped(&call) {
                return Ok(stopped());
            }
            if screen_locked() {
                self.retry_held().await;
            }
            let mut snapshot = Some(todos);
            let line_by = deadline + call_budget * QUEUE_WAITS;
            let line_by = dispatch_by.map_or(line_by, |by| by.min(line_by));
            loop {
                let stopped_worker =
                    record::ensure_enabled(&self.records.join("workers").join(&request.worker))
                        .is_err();
                if stopped_worker || self.unconfirmed.lock().unwrap().contains(&request.worker) {
                    if stopped_worker {
                        return Err("Desktop worker is stopped".into());
                    }
                    return Ok(finish(
                        bundle,
                        class,
                        "refused",
                        json!("stop_unconfirmed"),
                        false,
                    ));
                }
                let (ended, admission) = {
                    let mut desk = self.desk.lock().unwrap();
                    let now = Instant::now();
                    let held = self.unconfirmed.lock().unwrap();
                    let ended = desk.end(snapshot.take(), now, |worker| held.contains(worker));
                    self.leases
                        .lock()
                        .unwrap()
                        .retain_slots(|worker, todo| desk.holds(worker, todo, now));
                    (ended, desk.take(&request.worker, todo, now))
                };
                for worker in ended {
                    self.locked.leave(&worker).await;
                }
                let wait = match admission {
                    Ok(seat) => {
                        _seat = Some(seat);
                        break;
                    }
                    Err(wait) => wait,
                };
                if wait.first || Instant::now() + LEASE_POLL >= line_by {
                    let mut reply =
                        finish(bundle, class, "refused", json!("desktop_queued"), false);
                    reply["occupied"] = json!(wait.occupied);
                    return Ok(reply);
                }
                tokio::select! {
                    _ = tokio::time::sleep(LEASE_POLL) => {}
                    _ = Call::cancelled(&mut call) => {
                        self.desk.lock().unwrap().cancel_wait(&request.worker);
                        return Ok(stopped());
                    }
                }
            }
        } else if request.action == "stop" {
            _seat = self.desk.lock().unwrap().pin(&request.worker);
        }
        let reply_by = deadline.max(Instant::now() + call_budget);
        let deadline = dispatch_by.map_or(reply_by, |by| by.min(reply_by));
        let mut ticket = None;
        if request.action == "dispatch" {
            match self
                .locked
                .gate(&request.worker, screen_locked(), call.clone())
                .await
            {
                Ok(id) => ticket = Some(id),
                Err(refusal) => {
                    if Call::stopped(&call) {
                        return Ok(stopped());
                    }
                    if locked_use::opens_setup(refusal.reason) {
                        (self.show_setup)();
                    }
                    let mut reply = finish(bundle, class, "refused", json!(refusal.reason), false);
                    if let Some(message) = refusal.message {
                        reply["content"] = json!([{"type": "text", "text": message}]);
                    }
                    return Ok(reply);
                }
            }
        }
        if request.action == "dispatch" && !(self.desktop_ready)() {
            (self.show_setup)();
            return Ok(finish(
                Value::Null,
                Value::Null,
                "refused",
                json!("desktop_permissions_required"),
                false,
            ));
        }
        if request.action == "dispatch" && !unscoped_windows {
            let tool = request.tool.as_deref().unwrap_or_default();
            let arguments = request.arguments.clone().unwrap_or(Value::Null);
            if arguments.get("delivery_mode").is_some_and(|mode| {
                mode != "foreground"
                    || tool != "click"
                    || !arguments["window_id"].is_u64()
                    || request.approved_card.is_some()
            }) {
                return Ok(finish(
                    bundle,
                    class,
                    "refused",
                    json!("delivery_mode_not_allowed"),
                    false,
                ));
            }
            let resolved = self.resolve(tool, &arguments, request.instance.as_ref());
            observed = resolved["value"].clone();
            bundle = observed["bundle_id"].clone();
            class = resolved["value"]["class"].clone();
            let reason = if let Some(reason) = resolved["reason"].as_str() {
                json!(reason)
            } else if let Err(reason) = request.check_scope(&bundle) {
                json!(reason)
            } else {
                let requirement = resolved["value"]["requirement"]
                    .as_str()
                    .unwrap_or_default();
                let class_name = class.as_str().unwrap_or_default();
                match grants::check(bundle.as_str().unwrap_or_default(), requirement, class_name) {
                    Ok(()) => Value::Null,
                    Err(reason) if reason == "app_action_not_authorized" => {
                        let (app, requirement, class_name) = (
                            bundle.as_str().unwrap_or_default().to_owned(),
                            requirement.to_owned(),
                            class_name.to_owned(),
                        );
                        let answer = owner_answer(deadline, async move {
                            tokio::task::spawn_blocking(move || {
                                grants::ask_owner(&app, &requirement, &class_name)
                            })
                            .await
                            .unwrap_or("guards_unavailable")
                        })
                        .await;
                        if answer == "allowed" {
                            Value::Null
                        } else {
                            json!(answer)
                        }
                    }
                    Err(reason) => json!(reason),
                }
            };
            if !reason.is_null() || !bundle.is_string() || !class.is_string() {
                let reply = finish(
                    bundle,
                    class,
                    "refused",
                    if reason.is_null() {
                        json!("target_unverified")
                    } else {
                        reason
                    },
                    false,
                );
                log::info!(
                    "Desktop dispatch {worker} refused: {reply}",
                    worker = request.worker
                );
                return Ok(reply);
            }
        }
        let directory = self.records.join("workers").join(&request.worker);
        if matches!(request.action.as_str(), "start" | "stop" | "dispatch") {
            record::directory(&self.records, &request.worker, true)?;
        }
        if request.action == "stop" {
            record::latch(&directory)?;
            if !self.locked.cancel_turn(&request.worker).await {
                self.hold(&request.worker);
                return Err("stop_unconfirmed: Locked Use guardian did not exit".into());
            }
        }
        if matches!(request.action.as_str(), "start" | "dispatch") {
            record::ensure_enabled(&directory)?;
        }
        let worker_id = request.worker.clone();
        let slot = {
            let mut slots = self.workers.lock().await;
            if !matches!(request.action.as_str(), "start" | "dispatch")
                && !slots.contains_key(&worker_id)
            {
                if request.action == "stop" {
                    self.retire(&worker_id, &mut None).await?;
                }
                return match request.action.as_str() {
                    "status" | "stop" => Ok(json!({"state": "stopped", "pid": null})),
                    _ => Err("Unknown Desktop control action".into()),
                };
            }
            // Checked under the slot map lock, which shutdown's hold sweep also takes.
            if self.closing.load(std::sync::atomic::Ordering::SeqCst) {
                return Err("Desktop host is shutting down".into());
            }
            slots.entry(worker_id.clone()).or_default().clone()
        };
        let mut worker = if request.action == "dispatch" {
            let acquired = tokio::select! {
                biased;
                acquired = timeout_at(deadline, slot.lock()) => acquired,
                _ = Call::cancelled(&mut call) => return Ok(stopped()),
            };
            match acquired {
                Ok(worker) => worker,
                Err(_) => {
                    return Ok(finish(
                        bundle,
                        class,
                        "refused",
                        json!("desktop_busy"),
                        false,
                    ))
                }
            }
        } else {
            slot.lock().await
        };
        let mut judgement = Value::Null;
        let mut result: Result<Option<Value>> = async {
            match request.action.as_str() {
                "start" => {
                    if self.unconfirmed.lock().unwrap().contains(&worker_id) {
                        return Err(
                            "stop_unconfirmed: Stop must confirm the old driver exited".into()
                        );
                    }
                    self.start_driver(
                        &worker_id,
                        &directory,
                        &mut worker,
                        request.work_dir.as_deref(),
                    )
                    .await?
                }
                "dispatch" => {
                    if Call::stopped(&call) {
                        return Ok(Some(stopped()));
                    }
                    if self.closing.load(std::sync::atomic::Ordering::SeqCst)
                        || self.unconfirmed.lock().unwrap().contains(&worker_id)
                    {
                        return Ok(Some(finish(
                            bundle,
                            class,
                            "refused",
                            json!("stop_unconfirmed"),
                            false,
                        )));
                    }
                    let _settle = Settle {
                        drivers: self,
                        worker: &worker_id,
                    };
                    if let Some(wanted) = leases::Target::of(&observed).filter(|_| class != "observe") {
                        let todo = request.todo.as_deref().unwrap_or_default();
                        let todos = request.todos.as_deref().unwrap_or_default();
                        let live =
                            |held: &leases::Target| target::alive(&held.instance, held.window);
                        let wait = !self.records.join("window-wait.off").exists();
                        loop {
                            if Call::stopped(&call) {
                                return Ok(Some(stopped()));
                            }
                            let taken = self.current_leases().acquire(
                                &worker_id,
                                todo,
                                todos,
                                &wanted,
                                live,
                            );
                            match taken {
                                Ok(()) => break,
                                Err(_) if wait && Instant::now() + LEASE_POLL < deadline => {
                                    tokio::time::sleep(LEASE_POLL).await
                                }
                                Err(holder) => {
                                    log::info!(
                                        "Desktop dispatch {worker_id}: window held by {holder}"
                                    );
                                    return Ok(Some(finish(
                                        bundle,
                                        class,
                                        "refused",
                                        json!("window_busy"),
                                        false,
                                    )));
                                }
                            }
                        }
                    }
                    let tool = request.tool.as_deref().unwrap_or_default();
                    let acquired = tokio::select! {
                        biased;
                        _ = Call::cancelled(&mut call) => return Ok(Some(stopped())),
                        acquired = self.take_foreground(&worker_id, deadline) => acquired,
                    };
                    if !acquired {
                        return Ok(Some(finish(bundle, class, "refused", json!("desktop_busy"), false)));
                    }
                    if worker.is_none()
                        && !matches!(tool, "clipboard_status" | "clipboard_clear" | "clipboard_save")
                    {
                        self.start_driver(
                            &worker_id,
                            &directory,
                            &mut worker,
                            request.work_dir.as_deref(),
                        )
                        .await?;
                    }
                    if Call::stopped(&call) {
                        return Ok(Some(stopped()));
                    }
                    if !unscoped_windows {
                        if let Err(reason) = grants::check(
                            bundle.as_str().unwrap_or_default(),
                            observed["requirement"].as_str().unwrap_or_default(),
                            class.as_str().unwrap_or_default(),
                        ) {
                            return Ok(Some(finish(bundle, class, "refused", json!(reason), false)));
                        }
                    }
                    if screen_locked() {
                        return Ok(Some(finish(
                            bundle,
                            class,
                            "refused",
                            json!("screen_locked"),
                            false,
                        )));
                    }
                    let current = self.resolve(
                        request.tool.as_deref().unwrap_or_default(),
                        request.arguments.as_ref().unwrap_or(&Value::Null),
                        observed.get("instance"),
                    );
                    if !unscoped_windows && current["value"] != observed {
                        let reply =
                            finish(bundle, class, "refused", json!("target_mismatch"), false);
                        log::info!(
                            "Desktop dispatch {worker}: {reply}",
                            worker = request.worker
                        );
                        return Ok(Some(reply));
                    }
                    if Instant::now() >= deadline {
                        return Ok(Some(finish(
                            bundle,
                            class,
                            "refused",
                            json!("desktop_timeout"),
                            false,
                        )));
                    }
                    #[cfg(not(test))]
                    let limit = Duration::from_secs(30);
                    #[cfg(test)]
                    let limit = if delivery::live_proof() {
                        Duration::from_secs(30)
                    } else if request
                        .arguments
                        .as_ref()
                        .is_some_and(|args| args["fixture_timeline"].is_string())
                    {
                        Duration::from_secs(2)
                    } else {
                        Duration::from_millis(100)
                    };
                    // Lease and lock waits can end after shutdown began: check right before input.
                    if self.closing.load(std::sync::atomic::Ordering::SeqCst)
                        || self.unconfirmed.lock().unwrap().contains(&worker_id)
                    {
                        return Ok(Some(finish(
                            bundle,
                            class,
                            "refused",
                            json!("desktop_shutting_down"),
                            false,
                        )));
                    }
                    let todo = request.todo.as_deref().unwrap_or_default();
                    if !self.desk.lock().unwrap().holds(&worker_id, todo, Instant::now()) {
                        return Ok(Some(finish(bundle, class, "refused", json!("turn_stopped"), false)));
                    }
                    let mut admission = self.locked.act(&worker_id, ticket, call.clone()).await;
                    if Call::stopped(&call) {
                        if let Some(acting) = &mut admission {
                            acting.settled = true;
                        }
                        return Ok(Some(stopped()));
                    }
                    let Some(mut acting) = admission else {
                        return Ok(Some(finish(
                            bundle,
                            class,
                            "refused",
                            json!("screen_locked"),
                            false,
                        )));
                    };
                    if matches!(tool, "clipboard_clear" | "clipboard_save") {
                        let arguments = request.arguments.as_ref().unwrap_or(&Value::Null);
                        acting.settled = true;
                        let destination = if tool == "clipboard_save" {
                            match clipboard::save_destination(request.work_dir.as_deref(), arguments["filename"].as_str()) {
                                Ok(path) => Some(path),
                                Err(reason) => return Ok(Some(finish(bundle, class, "refused", json!(reason), false))),
                            }
                        } else {
                            None
                        };
                        let before = if request.approved_card.is_some() {
                            match clipboard::approved(tool, arguments, request.expected_change_count, request.destination.as_deref(), destination.as_deref()) {
                                Ok(count) => Some(count),
                                Err(reason) => return Ok(Some(finish(bundle, class, "refused", json!(reason), false))),
                            }
                        } else {
                            clipboard::change_count()
                        };
                        let approval = if request.approved_card.is_some() {
                            Some("allowed")
                        } else if destination.is_some()
                            || (arguments["secret_copy"] == true && !delivery::person_away(arguments))
                        {
                            Some("action_needs_card")
                        } else {
                            None
                        };
                        if Call::stopped(&call) {
                            return Ok(Some(stopped()));
                        }
                        if screen_locked() {
                            return Ok(Some(finish(bundle, class, "refused", json!("screen_locked"), false)));
                        }
                        if let Some(reason) = clipboard::clear_refusal(
                            delivery::person_away(arguments),
                            approval,
                        ) {
                            return Ok(Some(finish(bundle, class, "refused", json!(reason), false)));
                        }
                        if self.closing.load(std::sync::atomic::Ordering::SeqCst)
                            || Instant::now() >= deadline
                        {
                            return Ok(Some(finish(bundle, class, "refused", json!("unverifiable"), false)));
                        }
                        if before.is_none() || self.clipboard_counts.lock().unwrap().get(&worker_id).copied() != before {
                            return Ok(Some(finish(bundle, class, "refused", json!("clipboard_changed"), false)));
                        }
                        if approval.is_some()
                            && target::resolve(tool, arguments, observed.get("instance"))["value"] != observed
                        {
                            return Ok(Some(finish(bundle, class, "refused", json!("target_mismatch"), false)));
                        }
                        if let Some(path) = destination {
                            let call = call.clone();
                            let saved = tokio::task::spawn_blocking(move || clipboard::save(&path, before, || {
                                if Call::stopped(&call) { return Err("turn_stopped"); }
                                if screen_locked() { return Err("screen_locked"); }
                                if Instant::now() >= deadline { return Err("desktop_timeout"); }
                                Ok(())
                            })).await.unwrap_or(Err("guards_unavailable"));
                            return Ok(Some(match saved {
                                Ok(byte_length) => {
                                    let mut reply = finish(bundle, class, "allowed", Value::Null, true);
                                    reply["structuredContent"] = json!({"byte_length": byte_length});
                                    reply
                                }
                                Err(reason @ ("clipboard_saved_not_cleared" | "clipboard_saved_clear_unverifiable")) => finish(bundle, class, "allowed", json!(reason), true),
                                Err(reason) => finish(bundle, class, "refused", json!(reason), false),
                            }));
                        }
                        let (sent, status) = clipboard::clear(before);
                        let reason = if status.is_some() { Value::Null } else { json!("unverifiable") };
                        let mut reply = finish(bundle, class, "allowed", reason, sent);
                        if let Some(status) = status {
                            if let Some(count) = status["change_count"].as_i64() {
                                self.clipboard_counts.lock().unwrap().insert(worker_id.clone(), count as isize);
                            }
                            reply["structuredContent"] = status;
                        }
                        return Ok(Some(reply));
                    }
                    if tool == "clipboard_status" {
                        let status = timeout_at(
                            deadline.min(Instant::now() + limit),
                            tokio::task::spawn_blocking(clipboard::status),
                        )
                        .await
                        .ok()
                        .and_then(|result| result.ok())
                        .flatten();
                        acting.settled = true;
                        let reason = if status.is_some() {
                            Value::Null
                        } else {
                            json!("clipboard_unavailable")
                        };
                        let mut reply = finish(bundle, class, "allowed", reason, false);
                        if let Some(status) = status {
                            if let Some(count) = status["change_count"].as_i64() {
                                self.clipboard_counts.lock().unwrap().insert(worker_id.clone(), count as isize);
                            }
                            reply["structuredContent"] = status;
                        }
                        return Ok(Some(reply));
                    }
                    let active = worker.as_mut().unwrap();
                    let mut arguments = request.arguments.clone();
                    if let Some(fields) = arguments.as_mut().and_then(Value::as_object_mut) {
                        fields.remove("repeatable");
                    }
                    if let Some(arguments) = arguments.as_mut().filter(|_| class == "launch") {
                        arguments["bundle_id"] = bundle.clone();
                    }
                    let mut front = arguments.as_ref().is_some_and(|args| args["delivery_mode"] == "foreground");
                    if let Some(arguments) = arguments.as_mut().filter(|_| delivery::chosen(tool) && !front) {
                        arguments["delivery_mode"] = json!("background");
                    }
                    let seen = arguments.as_ref().and_then(|args| args["window_id"].as_u64())
                        .and_then(|id| active.views.get(&id)).map(|(_, read)| read.clone()).unwrap_or_default();
                    let effect = request.card_kind.map(commitment::Card::effect)
                        .or(request.effect.filter(|_| class != "observe"));
                    let aims = request.approved_card.is_none();
                    let held = !request.worker_pays;
                    let facts = request.payment_facts.as_ref();
                    let rows = arguments.as_ref()
                        .and_then(|args| args["window_id"].as_u64())
                        .and_then(|id| active.shown.get(&id).cloned()).unwrap_or_default();
                    let share = !self.listed(tool) || !self.records.join("shared-field-read.off").exists();
                    let approval = active.approval.take().filter(|_| (tool == "click" || facts.is_some()) && request.approved_card.is_some());
                    let secured = matches!(tool, "set_value" | "type_text" | "press_key") || self.listed(tool);
                    let mut key = request.arguments.as_ref().filter(|args| {
                        (tool == "press_key" || front) && aims && args["window_id"].is_u64()
                    });
                    let aim = loop {
                        let mut aim = None;
                        if let Some(args) = arguments.as_ref() {
                            let by = deadline.min(Instant::now() + limit);
                            let frame = active.frame(args);
                            let args = action_guard::sourced(args, &seen);
                            match action_guard::commitment(&mut active.channel, tool, &args, effect, frame, aims, held, by).await {
                                Ok(Some(judged)) => {
                                    judgement = json!({"card": judged.card, "label": judged.label});
                                    match commitment::admit(&judged, request.card_kind) {
                                        Ok(()) => aim = judged.aim,
                                        Err(reason) => {
                                            acting.settled = true;
                                            return Ok(Some(finish(bundle, class, "refused", json!(reason), false)));
                                        }
                                    }
                                }
                                Ok(None) => {}
                                Err(reason) => {
                                    acting.settled = reason != "desktop_timeout" || self.retire(&worker_id, &mut worker).await.is_ok();
                                    return Ok(Some(finish(bundle, class, "refused", json!(reason), false)));
                                }
                            }
                        }
                        // This read can move the window's revision, so it comes before the revision is settled.
                        if let Some(args) = arguments.as_ref().filter(|_| secured) {
                            let by = deadline.min(Instant::now() + limit);
                            let args = action_guard::sourced(args, &seen);
                            if let Err(reason) = action_guard::no_secure_field(&mut active.channel, tool, &args, &rows, share, by).await {
                                acting.settled = !matches!(reason, "desktop_timeout" | "driver_error")
                                    || self.retire(&worker_id, &mut worker).await.is_ok();
                                return Ok(Some(finish(bundle, class, "refused", json!(reason), false)));
                            }
                        }
                        // Only an approved input is held to the page its card showed.
                        if let Some(fields) = arguments.as_mut().filter(|_| aims && facts.is_none()).and_then(Value::as_object_mut) {
                            fields.remove("ui_tree_revision");
                        }
                        if let Some(args) = arguments.as_ref().filter(|args| !args["ui_tree_revision"].is_null() || facts.is_some()) {
                            let by = deadline.min(Instant::now() + limit);
                            if let Err(reason) = action_guard::revision(&mut active.channel, &active.views, &rows, args, approval.as_ref(), request.card_compare, facts, by).await {
                                acting.settled = matches!(reason, "stale_revision" | "payment_changed") || self.retire(&worker_id, &mut worker).await.is_ok();
                                return Ok(Some(finish(bundle, class, "refused", json!(reason), false)));
                            }
                        }
                        let Some(args) = key.take() else {
                            break aim;
                        };
                        let ready = || {
                            if Call::stopped(&call) {
                                Err("turn_stopped")
                            } else if self.closing.load(std::sync::atomic::Ordering::SeqCst)
                                || self.unconfirmed.lock().unwrap().contains(&worker_id)
                            {
                                Err("desktop_shutting_down")
                            } else if Instant::now() >= deadline {
                                Err("desktop_timeout")
                            } else {
                                Ok(())
                            }
                        };
                        match delivery::prepare_key(&mut active.channel, args, front, deadline, ready).await {
                            Ok(false) => break aim,
                            Ok(true) => {}
                            Err(reason) => {
                                acting.settled = !matches!(reason, "desktop_timeout" | "driver_error")
                                    || self.retire(&worker_id, &mut worker).await.is_ok();
                                return Ok(Some(finish(bundle, class, "refused", json!(reason), false)));
                            }
                        }
                        if self.resolve(tool, args, observed.get("instance"))["value"] != observed {
                            acting.settled = true;
                            return Ok(Some(finish(bundle, class, "refused", json!("target_mismatch"), false)));
                        }
                    };
                    let binding = match aim {
                        Some(aim::Aim::Menu(token)) => Some(("menu_item", token)),
                        Some(aim::Aim::Direct(token)) if !front => Some(("checked_control", token)),
                        _ => None,
                    };
                    if let (Some(args), Some((_, token))) = (arguments.as_mut(), &binding) {
                        *args = aim::bound_press(args, token.clone());
                    }
                    // The raise may have failed, or a floating window may still cover the point.
                    if let Some((window, pixels)) = arguments.as_ref().filter(|_| front).and_then(|args| aim::landing(tool, args)) {
                        let frame = arguments.as_ref().and_then(|args| active.frame(args));
                        let by = deadline.min(Instant::now() + limit);
                        let clear = match window.zip(frame) {
                            Some((window, frame)) => {
                                delivery::clearance(&mut active.channel, window, frame, &pixels, by).await == aim::Clearance::Clear
                            }
                            None => false,
                        };
                        // Sent to the window itself, it cannot land on what covers the point.
                        if !clear {
                            front = false;
                            if let Some(args) = arguments.as_mut() {
                                args["delivery_mode"] = json!("background");
                            }
                        }
                    }
                    // A preflight read can end after a stop or shutdown began.
                    if Call::stopped(&call) {
                        acting.settled = true;
                        return Ok(Some(stopped()));
                    }
                    if self.closing.load(std::sync::atomic::Ordering::SeqCst)
                        || self.unconfirmed.lock().unwrap().contains(&worker_id)
                    {
                        acting.settled = true;
                        return Ok(Some(finish(
                            bundle,
                            class,
                            "refused",
                            json!("desktop_shutting_down"),
                            false,
                        )));
                    }
                    // An app that stops painting while hidden, such as Firefox, only shows its
                    // current frame in front: raise a hidden window before reading it, while
                    // nobody is at the Mac.
                    let shown = arguments
                        .as_ref()
                        .filter(|read| tool == "get_window_state" && delivery::person_away(read) && self.records.join("raise-hidden.on").is_file())
                        .and_then(|read| Some((read["pid"].clone(), read["window_id"].as_u64()?)));
                    if let Some((pid, window)) = shown {
                        let by = deadline.min(Instant::now() + RAISE_WAIT);
                        let listing =
                            timeout_at(by, active.channel.call("list_windows", Some(json!({}))))
                                .await;
                        if listing
                            .ok()
                            .and_then(|listing| listing.ok())
                            .is_some_and(|listing| aim::hidden(&listing, window))
                            && !Call::stopped(&call)
                            && !self.closing.load(std::sync::atomic::Ordering::SeqCst)
                            && !self.unconfirmed.lock().unwrap().contains(&worker_id)
                            && arguments.as_ref().is_some_and(delivery::person_away)
                            && Instant::now() < by
                        {
                            let _ = timeout_at(
                                by,
                                active.channel.call(
                                    "bring_to_front",
                                    Some(json!({"pid": pid, "window_id": window})),
                                ),
                            )
                            .await;
                        }
                    }
                    let track_clipboard = clipboard::tracks(tool);
                    let before_copy = track_clipboard.then(clipboard::baseline).flatten();
                    let launch_chrome = tool == "launch_app"
                        && bundle.as_str().is_some_and(|id| id.eq_ignore_ascii_case(profile::BUNDLE));
                    if launch_chrome {
                        match profile::plan(&observed["requirement"]) {
                            Ok(profile::Launch::Start(args)) => arguments = Some(args),
                            Ok(profile::Launch::Running(pid, instance)) => {
                                chrome = Some(pid);
                                observed["instance"] = instance;
                            }
                            Err(reason) => {
                                acting.settled = true;
                                return Ok(Some(finish(bundle, class, "refused", json!(reason), false)));
                            }
                        }
                    }
                    if dispatch_by.is_some_and(|by| Instant::now() >= by) {
                        acting.settled = true;
                        return Ok(Some(finish(bundle, class, "refused", json!("desktop_timeout"), false)));
                    }
                    let action = arguments.as_ref().map(|args| active.driver_call(tool, args));
                    let (name, input) = match action {
                        Some(Some((name, args))) => (name, Some(args)),
                        Some(None) => {
                            acting.settled = true;
                            return Ok(Some(finish(bundle, class, "refused", json!("screenshot_context_missing"), false)));
                        }
                        None => (tool, None),
                    };
                    let mut outcome = if let Some(pid) = chrome {
                        Ok(Ok(self.open_tab(&directory, &request, pid, &observed["instance"], page.as_ref().and_then(Value::as_str))))
                    } else {
                        timeout_at(
                            reply_by.min(Instant::now() + limit),
                            active.channel.call(name, input),
                        )
                        .await
                    };
                    let mut sent = chrome.is_some() || active.channel.sent;
                    let mut clipboard = clipboard::observe(
                        before_copy,
                        outcome
                            .as_ref()
                            .ok()
                            .and_then(|result| result.as_ref().ok()),
                    );
                    let mut panel = false;
                    let point = arguments
                        .as_ref()
                        .and_then(|args| {
                            aim::landing(tool, args)
                                .map(|(window, pixels)| (window, active.frame(args), pixels))
                        });
                    if let (true, Ok(Ok(body)), Some(arguments)) =
                        (delivery::chosen(tool), &outcome, arguments.as_mut())
                    {
                        if clipboard["changed"] != true
                            && !front
                            && delivery::wants_foreground(body, tool == "click" && point.is_some())
                            && !self.records.join("foreground-retry.off").exists()
                            && !Call::stopped(&call)
                            && match point {
                                Some((Some(window), Some(frame), pixels)) => {
                                    let by = deadline.min(Instant::now() + limit);
                                    let clearance = delivery::clearance(&mut active.channel, window, frame, &pixels, by).await;
                                    panel = clearance == aim::Clearance::Panel;
                                    clearance == aim::Clearance::Clear
                                }
                                Some(_) => false,
                                None => true,
                            }
                            && !Call::stopped(&call)
                            && !self.closing.load(std::sync::atomic::Ordering::SeqCst)
                            && !self.unconfirmed.lock().unwrap().contains(&worker_id)
                            && Instant::now() < deadline
                            // A write between attempts can prevent a replay, but cannot verify a copy.
                            && before_copy.is_none_or(|before| clipboard::change_count() == Some(before.count))
                        {
                            let frame = active.frame(arguments);
                            let by = deadline.min(Instant::now() + limit);
                            let guard = async {
                                let mut retry = action_guard::sourced(arguments, &seen);
                                retry["delivery_mode"] = json!("foreground");
                                if let Some(judged) = action_guard::commitment(&mut active.channel, tool, &retry, effect, frame, false, held, by).await? {
                                    commitment::admit(&judged, request.card_kind)?;
                                }
                                if matches!(tool, "type_text" | "press_key") {
                                    action_guard::no_secure_field(&mut active.channel, tool, &action_guard::sourced(arguments, &seen), &rows, share, by).await?;
                                }
                                if request.approved_card.is_some()
                                    && (!arguments["ui_tree_revision"].is_null() || facts.is_some())
                                {
                                    action_guard::revision(&mut active.channel, &active.views, &rows, arguments, approval.as_ref(), request.card_compare, facts, by).await?;
                                }
                                Ok(())
                            }.await;
                            match guard {
                                Err(reason) if !sent || matches!(reason, "desktop_timeout" | "driver_error") => {
                                    acting.settled = !matches!(reason, "desktop_timeout" | "driver_error")
                                        || self.retire(&worker_id, &mut worker).await.is_ok();
                                    return Ok(Some(finish(bundle, class, "refused", json!(reason), sent)));
                                }
                                Ok(_) if !Call::stopped(&call)
                                    && !self.closing.load(std::sync::atomic::Ordering::SeqCst)
                                    && !self.unconfirmed.lock().unwrap().contains(&worker_id)
                                    && before_copy.is_none_or(|before| clipboard::change_count() == Some(before.count))
                                    && delivery::focus_matches(tool, arguments)
                                    && target::resolve(tool, arguments, observed.get("instance"))["value"] == observed
                                    && Instant::now() < by =>
                                {
                                    arguments["delivery_mode"] = json!("foreground");
                                    let (name, input) = active.driver_call(tool, arguments).ok_or("driver_error")?;
                                    outcome = timeout_at(by, active.channel.call(name, Some(input))).await;
                                    sent |= active.channel.sent;
                                    clipboard = clipboard::observe(
                                        before_copy,
                                        outcome.as_ref().ok().and_then(|result| result.as_ref().ok()),
                                    );
                                }
                                _ => {}
                            }
                        }
                    }
                    let mut body = Value::Null;
                    let mut reason = match outcome {
                        Ok(Ok(result)) => {
                            body = result;
                            acting.settled = true;
                            Value::Null
                        }
                        Ok(Err(error)) => json!(error.to_string()),
                        Err(_) => json!("driver call timed out"),
                    };
                    if !reason.is_null() {
                        #[cfg(test)]
                        if request
                            .arguments
                            .as_ref()
                            .is_some_and(|args| args["fixture_close_fails"] == true)
                        {
                            FAIL_RETIRE.store(true, Ordering::Relaxed);
                        }
                        match self.retire(&worker_id, &mut worker).await {
                            Ok(()) => acting.settled = true,
                            Err(error) => reason = json!(error.to_string()),
                        }
                    }
                    if tool == "zoom" && body["isError"] != true {
                        body = aim::picture(&body);
                    }
                    if let (Some(active), true) = (worker.as_mut(), tool == "get_window_state") {
                        let tree = &body["structuredContent"];
                        active.approval = arguments.as_ref()
                            .filter(|args| body["isError"] != true && action_guard::approval_read(args, tree))
                            .map(|_| tree.clone());
                        if let (Some(id), Some(args)) = (tree["window_id"].as_u64(), arguments.as_ref()) {
                            active.views.insert(id, (tree["ui_tree_revision"].clone(), args.clone()));
                            active.shown.insert(id, tree["snapshot_id"].clone());
                        }
                        let session = arguments.as_ref().and_then(|args| args["session"].as_str()).unwrap_or_default();
                        if let Some((window, frame)) = aim::frame(&body) {
                            active.frames.insert((session.to_owned(), window), frame);
                        }
                        if let Some((window, shot)) = tree["window_id"].as_u64().zip(aim::shot(&body)) {
                            active.shots.insert((session.to_owned(), window), shot);
                        }
                        if let Some(read) = active.approval.as_ref() {
                            if let Some(facts) = action_guard::read_facts(read, deadline.min(Instant::now() + limit)).await {
                                body["structuredContent"]["payment_facts"] = facts;
                            }
                        }
                    }
                    // A driver may return the state an input left its window in, as a read would.
                    let mut rows = Value::Null;
                    if let (Some(active), Some(id), Some(state)) = (
                        worker.as_mut(),
                        arguments.as_ref().and_then(|args| args["window_id"].as_u64()),
                        body.pointer_mut("/structuredContent/window_state")
                            .filter(|_| sent && tool != "get_window_state"),
                    ) {
                        if let Some((revision, _)) = active.views.get_mut(&id).filter(|_| state["window_id"] == id) {
                            if state["ui_tree_revision"].is_u64() {
                                *revision = state["ui_tree_revision"].clone();
                            }
                            if state["snapshot_id"].is_string() {
                                active.shown.insert(id, state["snapshot_id"].clone());
                            }
                            rows = state.as_object_mut().and_then(|state| state.remove("text")).unwrap_or_default();
                        }
                    }
                    if tool == "bring_to_front" {
                        delivery::raise_receipt(&mut body, &observed);
                    }
                    // The driver reports tool failures in its result, not on the channel.
                    let structured = &body["structuredContent"];
                    if (body["isError"] == true && structured["code"] == "screen_locked")
                        || (request.tool.as_deref() == Some("get_window_state")
                            && structured["degraded_reason"]
                                .as_str()
                                .is_some_and(|reason| reason.starts_with("screen_locked:")))
                    {
                        reason = json!("screen_locked");
                    } else if body["isError"] == true && chrome.is_some() {
                        reason = structured["code"].clone();
                    } else if body["isError"] == true && reason.is_null() {
                        reason = json!("driver_error");
                    }
                    if launch_chrome && chrome.is_none() && reason.is_null()
                        && profile::verified(&body["structuredContent"]["pid"], &observed["requirement"]).is_none()
                    {
                        body = Value::Null;
                        reason = json!("target_mismatch");
                    }
                    if unscoped_windows {
                        let dialog = reason.is_null() && target::system_dialog_visible();
                        body = scoped_windows(body, request.apps.as_deref().unwrap_or_default(), dialog);
                    }
                    delivery::reword(tool, &mut body, panel);
                    delivery::drop_hidden_tools(tool, &mut body);
                    if delivery::chosen(tool) && sent && reason != "screen_locked" {
                        let requested = arguments.as_ref().is_some_and(|args| args["delivery_mode"] == "foreground");
                        delivery::input_receipt(&mut body, &observed, requested, reply_by).await;
                        if let Some((kind, _)) = binding {
                            body["structuredContent"]["host_click"] = json!(kind);
                        }
                        if requested && !front {
                            body["structuredContent"]["host_foreground_retry"] = json!(true);
                        }
                    }
                    // Added after the action's own text is reworded: these are the window's words.
                    if let (true, Some(content)) = (rows.is_string(), body["content"].as_array_mut()) {
                        content.push(json!({"type": "text", "text": rows}));
                    }
                    drop(acting);
                    let mut reply = finish(bundle, class, "allowed", reason, sent);
                    if clipboard::tracks(tool) {
                        if !sent || !reply["reason"].is_null() || Call::stopped(&call) {
                            clipboard = json!("unverifiable");
                        }
                        if let Some(count) = clipboard.as_object_mut().and_then(|v| v.remove("count")).and_then(|v| v.as_i64()) {
                            self.clipboard_counts.lock().unwrap().insert(worker_id.clone(), count as isize);
                        }
                        reply["clipboard"] = clipboard;
                    }
                    log::info!(
                        "Desktop dispatch {worker}: {reply}",
                        worker = request.worker
                    );
                    for key in ["content", "structuredContent"] {
                        if !body[key].is_null() {
                            reply[key] = body[key].take();
                        }
                    }
                    return Ok(Some(reply));
                }
                "stop" => {
                    self.leases.lock().unwrap().pin(&worker_id);
                    let running = worker
                        .as_mut()
                        .and_then(|active| active.channel.running().then_some(active.channel.pid));
                    if let Some(pid) = running {
                        if let Err(error) = record::verify(&directory, pid) {
                            self.hold(&worker_id);
                            return Err(format!("stop_unconfirmed: {error}").into());
                        }
                    }
                    self.retire(&worker_id, &mut worker).await?;
                }
                "status" => {}
                _ => return Err("Unknown Desktop control action".into()),
            }
            if let Some(pid) = worker.as_ref().map(|worker| worker.channel.pid) {
                #[cfg(test)]
                if request.action == "start" && LATCH_ON_RESPONSE.swap(false, Ordering::Relaxed) {
                    record::latch(&directory)?;
                }
                let valid = record::directory(&self.records, &request.worker, false)
                    .and_then(|_| record::ensure_enabled(&directory))
                    .and_then(|_| record::verify(&directory, pid));
                if let Err(error) = valid {
                    if request.action == "start" {
                        self.retire(&worker_id, &mut worker).await?;
                    }
                    return Err(error);
                }
            }
            Ok(None)
        }
        .await;
        if let (false, Ok(Some(reply))) = (judgement.is_null(), result.as_mut()) {
            reply["commitment"] = judgement;
        }
        // A driver whose exit is unconfirmed stays in its slot so Stop can confirm it.
        if !self.unconfirmed.lock().unwrap().contains(&worker_id)
            && worker
                .as_mut()
                .is_some_and(|worker| !worker.channel.running())
        {
            let _ = self.retire(&worker_id, &mut worker).await;
        }
        if worker.is_none() {
            let mut slots = self.workers.lock().await;
            // The map and this request must be the only owners before removal.
            if Arc::strong_count(&slot) == 2 {
                slots.remove(&worker_id);
            }
        }
        Ok(result?.unwrap_or_else(|| match worker.as_ref() {
            Some(worker) => json!({"state": "running", "pid": worker.channel.pid}),
            None => json!({"state": "stopped", "pid": null}),
        }))
    }

    /// A window wait can outlive its snapshot of active todos. Keep in-flight
    /// leases until their worker settles, even after the daemon ends the todo.
    fn current_leases(&self) -> std::sync::MutexGuard<'_, leases::Leases> {
        let ended = self.ended.lock().unwrap();
        let mut leases = self.leases.lock().unwrap();
        leases.retain_slots(|_, todo| !ended.contains(todo));
        leases
    }

    /// Opens a named Chrome window by Apple Event and records its tab for closeEnded.
    fn open_tab(&self, directory: &Path, request: &Request, pid: i32, instance: &Value, url: Option<&str>) -> Value {
        let todo = request.todo.as_deref().unwrap_or_default();
        let token = tabs::token();
        let event = tabs::open(pid, &token, url);
        let Some(mut record) = tabs::opened(todo, pid, &token, &event) else {
            let (details, message) = match event {
                tabs::Event::OpenFailed {
                    code,
                    stage,
                    os_status,
                    elapsed_ms,
                } => {
                    let details = json!({"code": code, "stage": stage, "os_status": os_status, "elapsed_ms": elapsed_ms});
                    log::warn!("Chrome open_tab: {details}");
                    let status = os_status
                        .map(|status| format!(" (OSStatus {status})"))
                        .unwrap_or_default();
                    let message = format!("Chrome returned {code} during {stage} after {elapsed_ms} ms{status}.");
                    (details, message)
                }
                _ => (
                    json!({"code": "open_tab_failed"}),
                    "Chrome returned open_tab_failed.".to_owned(),
                ),
            };
            return json!({"isError": true, "structuredContent": details,
                "content": [{"type": "text", "text": format!("{message} List windows and read again before input. Do not repeat open_tab.")}]});
        };
        record.instance = Some(instance.clone());
        let failed = |code| {
            json!({"isError": true, "structuredContent": {"code": code, "name": token},
            "content": [{"type": "text", "text": format!(
                "Chrome opened {token}. List windows and read it again before input. Do not repeat open_tab.")}]})
        };
        if let Err(error) = tabs::append(directory, record.clone()) {
            log::warn!("Desktop open_tab {token} was not recorded: {error}");
            return failed("open_tab_unrecorded");
        }
        let Some(target) = tabs::window(&record) else {
            return failed("target_unverified");
        };
        if self
            .leases
            .lock()
            .unwrap()
            .acquire(
                &request.worker,
                todo,
                request.todos.as_deref().unwrap_or_default(),
                &target,
                |held| target::alive(&held.instance, held.window),
            )
            .is_err()
        {
            return failed("window_busy");
        }
        let window = target.window;
        let next = match url {
            Some(url) => format!("It was sent to {url}. Read it with get_window_state; if the page is not there, type the address."),
            None => "Read it with get_window_state, then type the address.".into(),
        };
        json!({"structuredContent": {"pid": pid, "window_id": window, "name": token},
            "content": [{"type": "text", "text": format!(
                "Opened a Chrome window named {token}: pid {pid}, window_id {window}. {next}")}]})
    }

    /// Records the todos the daemon ended and stops their calls; a todo listed live is no longer ended.
    fn end_todos(&self, ended: &[String], live: &[String]) -> Result<Value> {
        use std::io::Write;
        let ended = {
            let mut known = self.ended.lock().unwrap();
            known.retain(|todo| !live.contains(todo));
            known.extend(ended.iter().filter(|todo| !live.contains(todo)).cloned());
            let mut file = tempfile::NamedTempFile::new_in(&self.records)?;
            file.write_all(&serde_json::to_vec(&*known)?)?;
            file.as_file().sync_all()?;
            file.persist(self.records.join(ENDED_TODOS))?;
            known.clone()
        };
        let mut stopped = 0;
        for (_, signal, todo) in self.calls.lock().unwrap().values() {
            if ended.contains(todo) && !signal.send_replace(true) {
                stopped += 1;
            }
        }
        Ok(json!({"ended": ended.len(), "stopped": stopped}))
    }

    /// Closes the recorded tabs of todos that are no longer live, one sweep at a time.
    async fn close_ended(&self, live: &[String]) -> Result<Value> {
        let Ok(_one) = self.sweep.try_lock() else {
            return Err("desktop_busy".into());
        };
        let mut report = tabs::inventory();
        let mark = self.dispatched.lock().unwrap().mark();
        let mut closed = 0usize;
        let mut gone = std::collections::HashSet::new();
        let mut candidates = Vec::new();
        for (worker_id, directory) in tabs::holders(&self.records) {
            match tabs::read(&directory) {
                Ok(rows) => candidates.extend(
                    rows.into_iter()
                        .map(|record| (worker_id.clone(), directory.clone(), record)),
                ),
                Err(error) => log::warn!("Desktop closeEnded skipped {worker_id}: {error}"),
            }
        }
        candidates.sort_by_key(|(_, _, record)| record.created_at);
        for (worker_id, directory, record) in candidates {
            if self.closing.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            let slot = self
                .workers
                .lock()
                .await
                .entry(worker_id.clone())
                .or_default()
                .clone();
            let worker = slot.lock().await;
            let current = tabs::read(&directory).is_ok_and(|rows| rows.contains(&record));
            if current {
                let keep = 'decide: {
                    let Ok(_input) = self.foreground.try_lock() else {
                        break 'decide true;
                    };
                    let skip = self.dispatched.lock().unwrap().active(&record.todo, live);
                    if skip
                        || self.closing.load(std::sync::atomic::Ordering::SeqCst)
                        || !self.locked.cleanup_allowed().await
                    {
                        break 'decide true;
                    }
                    if !tabs::process_exists(record.pid) {
                        break 'decide false;
                    }
                    let window = match tabs::lookup(&record) {
                        Ok(Some(window)) => window,
                        Ok(None) => break 'decide false,
                        Err(()) => break 'decide true,
                    };
                    match tabs::present(&record) {
                        tabs::Seen::Absent => break 'decide false,
                        tabs::Seen::Unknown => break 'decide true,
                        tabs::Seen::Present => {}
                    }
                    if !self.locked.cleanup_allowed().await
                        || self.closing.load(std::sync::atomic::Ordering::SeqCst)
                        || !target::alive(&window.instance, window.window)
                    {
                        break 'decide true;
                    }
                    let reserved = {
                        let dispatched = self.dispatched.lock().unwrap();
                        let desk = self.desk.lock().unwrap();
                        let mut leases = self.leases.lock().unwrap();
                        leases.retain_slots(|worker, todo| {
                            desk.holds(worker, todo, Instant::now())
                                && dispatched.active(todo, live)
                        });
                        !dispatched.active(&record.todo, live) && leases.reserve(&window)
                    };
                    if !reserved {
                        break 'decide true;
                    }
                    let event = tabs::close(&record);
                    self.leases.lock().unwrap().finish_close();
                    if matches!(event, tabs::Event::Done(_)) {
                        closed += 1;
                        if !target::alive(&window.instance, window.window) {
                            gone.insert(window.window);
                        }
                        false
                    } else {
                        true
                    }
                };
                if !keep {
                    let rewritten = tabs::read(&directory).and_then(|mut rows| {
                        rows.retain(|row| row != &record);
                        tabs::write(&directory, &rows)
                    });
                    if let Err(error) = rewritten {
                        log::warn!("Desktop closeEnded left {worker_id} unchanged: {error}");
                    }
                }
            }
            let idle = worker.is_none();
            drop(worker);
            let mut slots = self.workers.lock().await;
            if idle && Arc::strong_count(&slot) == 2 {
                slots.remove(&worker_id);
            }
        }
        self.dispatched.lock().unwrap().forget(mark);
        report["closed"] = json!(closed);
        let chrome = &mut report["browsers"]["chrome"];
        chrome["skipped"] = json!(chrome["seen"]
            .as_u64()
            .unwrap_or_default()
            .saturating_sub(gone.len() as u64));
        Ok(report)
    }

    /// The only way a driver leaves its slot: its exit is confirmed, or the worker is marked
    /// unconfirmed and keeps the slot, its leases and any parked foreground lock until a Stop
    /// confirms it.
    async fn take_foreground(&self, worker_id: &str, deadline: Instant) -> bool {
        let Ok(guard) = timeout_at(deadline, self.foreground.clone().lock_owned()).await else {
            return false;
        };
        self.foreground_owner
            .lock()
            .unwrap()
            .insert(worker_id.to_owned(), guard);
        true
    }

    #[cfg(test)]
    async fn locked_use(&self, worker: &str, locked: bool) -> bool {
        self.locked.gate(worker, locked, None).await.is_ok()
    }

    /// A held worker gets no input; finishing its stop keeps it from holding a locked Mac
    /// from the next worker once its driver has exited.
    async fn retry_held(&self) {
        let held: Vec<String> = self.unconfirmed.lock().unwrap().iter().cloned().collect();
        for worker_id in held {
            let slot = self.workers.lock().await.get(&worker_id).cloned();
            let Some(slot) = slot else {
                let _ = self.retire(&worker_id, &mut None).await;
                continue;
            };
            if let Ok(mut worker) = slot.try_lock_owned() {
                let _ = self.retire(&worker_id, &mut worker).await;
            }
        }
    }

    #[cfg(test)]
    async fn may_act(&self, worker: &str) -> Option<locked_use::Acting> {
        self.locked.act(worker, None, None).await
    }

    /// Marks a worker unconfirmed: no start or input, and its leases stay pinned.
    fn hold(&self, worker_id: &str) {
        self.unconfirmed
            .lock()
            .unwrap()
            .insert(worker_id.to_owned());
        self.leases.lock().unwrap().pin(worker_id);
        self.locked.hold(worker_id);
    }

    async fn retire(&self, worker_id: &str, worker: &mut Option<Worker>) -> Result<()> {
        let confirmed: Result<()> = async {
            if let Some(active) = worker.as_mut() {
                let pid = active.channel.pid;
                #[cfg(test)]
                if FAIL_RETIRE.swap(false, Ordering::Relaxed) {
                    active.channel.drop_stream();
                    return Err("fixture close failure".into());
                }
                active.channel.close().await?;
                record::verify_gone(pid)?;
            }
            Ok(())
        }
        .await;
        match confirmed {
            Ok(()) => {
                *worker = None;
                if !self.locked.retired(worker_id).await {
                    self.hold(worker_id);
                    return Err("stop_unconfirmed: Locked Use guardian did not exit".into());
                }
                self.leases.lock().unwrap().release(worker_id);
                self.desk.lock().unwrap().leave(worker_id);
                self.clipboard_counts.lock().unwrap().remove(worker_id);
                self.foreground_owner.lock().unwrap().remove(worker_id);
                self.unconfirmed.lock().unwrap().remove(worker_id);
                Ok(())
            }
            Err(error) => {
                self.hold(worker_id);
                Err(format!("stop_unconfirmed: {error}").into())
            }
        }
    }

    /// Whether only the bundled driver lists the tool.
    fn listed(&self, tool: &str) -> bool {
        target::class(tool).is_none() && self.tools.iter().any(|entry| entry["name"] == tool)
    }

    /// A listed tool needs the same target as setting a value.
    fn resolve(&self, tool: &str, arguments: &Value, instance: Option<&Value>) -> Value {
        target::resolve(if self.listed(tool) { "set_value" } else { tool }, arguments, instance)
    }

    async fn start_driver(
        &self,
        worker_id: &str,
        directory: &std::path::Path,
        worker: &mut Option<Worker>,
        work_dir: Option<&std::path::Path>,
    ) -> Result<()> {
        let mut starting = record::Starting::begin(directory)?;
        let app = self
            .binary
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
            .ok_or("Invalid bundled driver path")?;
        let mut signature = Command::new("/bin/bash");
        signature
            .args(["-c", include_str!("../../verify-macos-bundle.sh"), "--"])
            .arg(app)
            .arg("--driver-only")
            .env_clear()
            .env("PATH", &self.verification_path)
            .kill_on_drop(true);
        if !timeout(Duration::from_secs(5), signature.output())
            .await
            .map_err(|_| "Driver signature validation timed out")??
            .status
            .success()
        {
            return Err("Driver signature validation failed".into());
        }
        if worker.is_none() {
            let directory = tempfile::Builder::new()
                .prefix("d-")
                .permissions(std::fs::Permissions::from_mode(0o700))
                .tempdir_in(work_dir.ok_or("workDir is required")?.canonicalize()?)?;
            let home = directory
                .path()
                .to_str()
                .ok_or("Invalid worker directory")?;
            let channel = channel::Channel::open(
                &self.binary,
                &self.machine,
                &[
                    ("HOME", home),
                    ("TMPDIR", home),
                    ("CUA_DRIVER_RS_HOME", home),
                    ("CUA_DRIVER_RS_TELEMETRY_ENABLED", "0"),
                    ("CUA_DRIVER_RS_UPDATE_CHECK", "0"),
                    ("CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT", "1"),
                ],
            )
            .await?;
            *worker = Some(Worker {
                channel,
                _directory: directory,
                frames: BTreeMap::new(),
                shots: BTreeMap::new(),
                views: BTreeMap::new(),
                shown: BTreeMap::new(),
                approval: None,
            });
        }
        let pid = worker.as_ref().unwrap().channel.pid;
        if let Err(error) =
            record::publish(directory, pid).and_then(|_| record::ensure_enabled(directory))
        {
            starting.preserve();
            #[cfg(test)]
            if FAIL_START_CLEANUP.swap(false, Ordering::Relaxed) {
                FAIL_RETIRE.store(true, Ordering::Relaxed);
            }
            self.retire(worker_id, worker).await?;
            starting.cleanup_verified();
            return Err(error);
        }
        Ok(())
    }
}

#[cfg(test)]
mod peer_tests {
    use super::*;

    #[tokio::test]
    async fn shared_loop_checks_each_stream_before_dispatch() {
        use tokio::io::{duplex, AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};

        struct Handler(std::sync::atomic::AtomicUsize);
        impl host::Handler<DuplexStream> for Handler {
            fn admit(&self, _: &DuplexStream) -> bool {
                self.0.fetch_add(1, Ordering::Relaxed) == 1
            }

            async fn request(&self, request: Request, _: Instant) -> Result<Value> {
                assert_eq!(self.0.load(Ordering::Relaxed), 2);
                Ok(json!(request.action))
            }

            fn disconnected(&self, _: (String, String)) {
                panic!("build requests cannot revoke calls")
            }
        }

        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let handler = Arc::new(Handler(Default::default()));
        let task = tokio::spawn(host::serve(handler, async move || {
            Ok(rx.recv().await.unwrap())
        }));
        for expected in [json!({"ok": false, "error": "not_daemon"}),
                         json!({"ok": true, "result": "build"})] {
            let (mut client, stream) = duplex(256);
            client.write_all(b"{\"action\":\"build\"}\n").await.unwrap();
            tx.send(stream).await.unwrap();
            let mut line = String::new();
            timeout(Duration::from_secs(2), BufReader::new(client).read_line(&mut line))
                .await.unwrap().unwrap();
            assert_eq!(serde_json::from_str::<Value>(&line).unwrap(), expected);
        }
        task.abort();
    }

    #[test]
    fn shared_grants_bind_the_app_to_the_todo_and_verified_identity() {
        let request: host::Request = serde_json::from_value(json!({
            "action": "dispatch", "apps": ["Editor"]
        })).unwrap();
        assert_eq!(request.check_scope(&json!("editor")), Ok(()));
        assert_eq!(request.check_scope(&json!("other")), Err("app_not_in_todo_scope"));
        assert_eq!(request.check_scope(&json!("io.hyperneo.app")), Err("app_not_grantable"));

        let stored = |account: &str, app: &str| Ok((account, app) == ("all\nverified", "editor"));
        assert_eq!(host::check_grant("editor", "verified", false, stored), Ok(()));
        assert_eq!(host::check_grant("editor", "changed", false, stored), Err("app_action_not_authorized"));
        assert_eq!(host::check_grant("editor", "verified", true, |_, _| Err("guards_unavailable")), Err("guards_unavailable"));
        let wildcard = |account: &str, app: &str| Ok(account == "*" && app == "*");
        assert_eq!(host::check_grant("editor", "verified", false, wildcard), Err("app_action_not_authorized"));
        assert_eq!(host::check_grant("editor", "verified", true, wildcard), Ok(()));
    }

    #[test]
    fn shared_request_keeps_todo_scope_and_rejects_peer_claims() {
        let mut body = json!({
            "action": "dispatch", "worker": "worker-a", "todo": "one",
            "todos": ["one"], "apps": ["editor"], "cardCompare": "values"
        });
        let request: host::Request = serde_json::from_value(body.clone()).unwrap();
        assert_eq!(request.todo.as_deref(), Some("one"));
        assert_eq!(request.todos.unwrap(), ["one"]);
        assert_eq!(request.apps.unwrap(), ["editor"]);
        assert!(matches!(request.card_compare, Some(host::CardCompare::Values)));
        body["peer"] = json!(42);
        assert!(serde_json::from_value::<host::Request>(body).is_err());
    }

    #[test]
    fn shared_peer_requires_matching_pid_and_process_start() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("runtime.json");
        let sidecar = StdMutex::new(None);
        std::fs::write(&path, br#"{"pid":42,"startedAt":160999}"#).unwrap();
        let accepted = |pid, seconds| {
            host::authorized(pid, &sidecar, &path, |observed| {
                assert_eq!(observed, 42);
                seconds
            })
        };
        assert!(accepted(42, Some(100)));
        assert!(accepted(42, Some(160)));
        assert!(!accepted(42, Some(99)));
        assert!(!accepted(42, Some(161)));
        assert!(!accepted(42, None));
        assert!(!accepted(43, Some(100)));
        std::fs::write(&path, b"{}").unwrap();
        assert!(!accepted(42, Some(100)));
    }

    #[tokio::test]
    async fn private_worker_stdio_checks_version_and_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("worker");
        std::fs::write(&binary, r#"#!/usr/bin/python3
import json, os, sys
assert sys.argv[1:3] == ["__private-worker", "--generation"] and len(sys.argv) == 4
for index, line in enumerate(sys.stdin):
    req = json.loads(line)
    assert req["generation"] == sys.argv[3] and req["request_id"] == index
    assert req["protocol_version"] == 1
    if index == 0:
        assert req["operation"] == "initialize"
        result = {"metadata": {"driver_version": os.environ["VERSION"]}}
    else:
        assert req["operation"] == "call"
        result = {"tool": req["name"]}
    print(json.dumps(dict(protocol_version=1, request_id=index, generation=sys.argv[3],
                          ok=True, completion="completed", result=result)), flush=True)
"#).unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        let open = async |version: &str| { channel::Channel::open_stdio(&binary, &[("VERSION", version)]).await };
        assert!(matches!(open("0.83.0").await, Err(e) if e.to_string() == "Driver version validation failed"));
        let mut worker = open("0.91.1").await.unwrap();
        assert_eq!(worker.call("list_windows", None).await.unwrap()["tool"], "list_windows");
        let by = Instant::now() + Duration::from_secs(2);
        let views = BTreeMap::new();
        let args = json!({"window_id": 1, "ui_tree_revision": 5});
        assert_eq!(action_guard::revision(&mut worker, &views, &Value::Null, &args, None, None, None, by).await, Err("stale_revision"));
        worker.close().await.unwrap();
        assert!(!worker.running());
    }

    #[test]
    fn system_panel_notice_does_not_disclose_or_target_the_panel() {
        let listing = json!({
            "structuredContent": {"windows": [{"pid": -1, "title": "Private", "window_id": 123}]},
            "content": [{"type":"text", "text":"Private"}]
        });
        let quiet = scoped_windows(listing.clone(), &[], false);
        assert_eq!(quiet["content"][0]["text"], "");
        let visible = scoped_windows(listing, &[], true);
        assert_eq!(visible["structuredContent"], json!({"windows":[]}));
        assert_eq!(
            visible["content"],
            json!([{"type":"text", "text":
                "A macOS dialog is visible. If it blocks this task, report it to Neo for human help."
            }])
        );
    }

    #[test]
    fn the_guardian_is_the_bundled_helper_app() {
        assert_eq!(
            locked_use_guardian(Path::new("/Applications/HyperNeo.app/Contents/MacOS/cua-driver")),
            Path::new("/Applications/HyperNeo.app/Contents/Helpers/HyperNeo Locked Use.app/Contents/MacOS/hyperneo-locked-use")
        );
    }
    #[test]
    fn reaped_sidecar_is_not_authorized() {
        let child = std::process::Command::new("/usr/bin/true").spawn().unwrap();
        let pid = child.id();
        let directory = tempfile::tempdir().unwrap();
        let drivers = Drivers {
            workers: Mutex::new(BTreeMap::new()),
            calls: StdMutex::default(),
            tools: Vec::new(),
            binary: PathBuf::new(),
            verification_path: String::new(),
            records: directory.path().into(),
            machine: tempfile::tempfile().unwrap(),
            descriptor: directory.path().join("missing-runtime.json"),
            sidecar: Arc::new(StdMutex::new(Some(child))),
            desktop_ready: Arc::new(|| true),
            show_setup: Arc::new(|| {}),
            leases: StdMutex::default(),
            desk: StdMutex::default(),
            clipboard_counts: StdMutex::default(),
            foreground: Arc::default(),
            foreground_owner: StdMutex::default(),
            closing: Default::default(),
            unconfirmed: StdMutex::default(),
            locked: idle_gatekeeper(),
            dispatched: StdMutex::default(),
            sweep: Mutex::new(()),
            ended: StdMutex::default(),
        };
        assert_eq!(wait_unreaped(pid).unwrap(), (Some(0), None));
        assert!(drivers.authorized(pid));
        let mut child = drivers.sidecar.lock().unwrap().take().unwrap();
        child.wait().unwrap();
        assert!(!drivers.authorized(pid));
    }

    fn idle_gatekeeper() -> locked_use::Gatekeeper {
        let (locked, gatekeeper) =
            locked_use::Gatekeeper::new(PathBuf::new(), |_| true, None, false);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(gatekeeper);
        }
        locked
    }

    fn locked_use_drivers(directory: &TempDir, guardian: Option<&str>) -> Drivers {
        let path = directory.path().join("hyperneo-locked-use");
        let workers = directory.path().join("workers");
        let (locked, gatekeeper) = locked_use::Gatekeeper::new(
            path.clone(),
            move |worker| record::ensure_enabled(&workers.join(worker)).is_ok(),
            None,
            false,
        );
        tokio::spawn(gatekeeper);
        if let Some(script) = guardian {
            std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        Drivers {
            workers: Mutex::new(BTreeMap::new()),
            calls: StdMutex::default(),
            tools: Vec::new(),
            binary: PathBuf::new(),
            verification_path: String::new(),
            records: directory.path().into(),
            machine: tempfile::tempfile().unwrap(),
            descriptor: directory.path().join("missing-runtime.json"),
            sidecar: Arc::new(StdMutex::new(None)),
            desktop_ready: Arc::new(|| true),
            show_setup: Arc::new(|| {}),
            leases: StdMutex::default(),
            desk: StdMutex::default(),
            clipboard_counts: StdMutex::default(),
            foreground: Arc::default(),
            foreground_owner: StdMutex::default(),
            closing: Default::default(),
            unconfirmed: StdMutex::default(),
            locked,
            dispatched: StdMutex::default(),
            sweep: Mutex::new(()),
            ended: StdMutex::default(),
        }
    }

    async fn released(drivers: &Drivers, worker: &str) -> bool {
        for _ in 0..150 {
            if drivers.locked_use(worker, false).await {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        false
    }

    #[tokio::test]
    async fn a_window_wait_observes_an_ended_holder_only_after_its_input_settles() {
        let directory = tempfile::tempdir().unwrap();
        let drivers = locked_use_drivers(&directory, None);
        let window = leases::Target { instance: json!({"pid": 9}), window: 1 };
        let snapshot = vec!["first".to_owned(), "second".to_owned()];
        let take = |worker: &str, todo: &str| {
            drivers.current_leases().acquire(worker, todo, &snapshot, &window, |_| true)
        };
        for busy in [true, false] {
            drivers.end_todos(&[], &snapshot).unwrap();
            take("a", "first").unwrap();
            if !busy {
                drivers.leases.lock().unwrap().settle("a");
            }
            assert_eq!(take("b", "second"), Err("a".into()));
            drivers.end_todos(&snapshot[..1], &snapshot[1..]).unwrap();
            if busy {
                assert_eq!(take("b", "second"), Err("a".into()));
                drivers.leases.lock().unwrap().settle("a");
            }
            take("b", "second").unwrap();
            drivers.leases.lock().unwrap().release("b");
        }
    }

    #[tokio::test]
    async fn build_reports_the_app_version_and_commit() {
        let directory = tempfile::tempdir().unwrap();
        let drivers = locked_use_drivers(&directory, None);
        let request = serde_json::from_str(r#"{"action":"build"}"#).unwrap();
        let build = drivers
            .request(request, Instant::now() + Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(build["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(build["driverVersion"], "0.91.1");
        assert_eq!(build["features"], json!(["targetVisible", "approvedCardView", "paymentFacts", "paymentRead", "commitmentGate", "endTodos", "workerPays"]));
        let commit = build["commit"].as_str().unwrap();
        assert_eq!(Some(commit), option_env!("HYPERNEO_BUILD_COMMIT"));
        assert!(commit.len() == 40 && commit.bytes().all(|b| b.is_ascii_hexdigit()));
    }

    #[tokio::test]
    async fn locked_use_renews_only_for_admitted_actions() {
        let directory = tempfile::tempdir().unwrap();
        let seen = directory.path().join("seen");
        let drivers = locked_use_drivers(
            &directory,
            Some(&format!(
                "echo 'covered 1'; echo unlocked; while read line; do echo \"$line\" >> '{}'; done; echo 'ended owner_gone'",
                seen.display()
            )),
        );
        assert!(drivers.locked_use("owner", true).await);
        assert!(drivers.locked_use("other", false).await);
        assert!(drivers.locked_use("owner", false).await);
        let mut action = drivers.may_act("other").await.unwrap();
        action.settled = true;
        drop(action);
        assert!(drivers.locked.leave("other").await);
        drivers.retire("owner", &mut None).await.unwrap();
        assert!(released(&drivers, "other").await);
        for _ in 0..50 {
            if std::fs::read_to_string(&seen).is_ok_and(|text| text == "alive\n") {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("guardian did not get exactly one keep-alive");
    }

    #[tokio::test]
    async fn locked_use_refuses_the_next_worker_after_owner_input_during_release() {
        let directory = tempfile::tempdir().unwrap();
        let drivers = locked_use_drivers(
            &directory,
            Some("echo 'covered 1'; echo unlocked; while read line; do :; done; echo owner_input; echo 'ended owner_gone'"),
        );
        assert!(drivers.locked_use("owner", true).await);
        drivers.retire("owner", &mut None).await.unwrap();
        assert!(!drivers.locked_use("other", true).await);
        assert!(drivers.locked_use("other", false).await);
        assert!(drivers.locked_use("other", true).await);
        drivers.retire("other", &mut None).await.unwrap();
    }

    #[tokio::test]
    async fn locked_use_stays_refused_when_the_guardian_refuses_or_is_missing() {
        let directory = tempfile::tempdir().unwrap();
        let refusing = locked_use_drivers(&directory, Some("echo 'ended not_installed'; exit 2"));
        assert!(!refusing.locked_use("owner", true).await);
        assert!(released(&refusing, "other").await);
        let directory = tempfile::tempdir().unwrap();
        let missing = locked_use_drivers(&directory, None);
        assert!(!missing.locked_use("owner", true).await);
        assert!(missing.locked_use("owner", false).await);
    }

    #[tokio::test]
    async fn a_call_admitted_before_a_locked_use_session_cannot_act_during_it() {
        let directory = tempfile::tempdir().unwrap();
        let drivers = locked_use_drivers(
            &directory,
            Some("echo 'covered 1'; echo unlocked; while read line; do :; done; echo 'ended owner_gone'"),
        );
        assert!(drivers.locked_use("other", false).await);
        assert!(drivers.locked_use("owner", true).await);
        assert!(drivers.may_act("other").await.is_none());
        assert!(drivers.may_act("owner").await.is_some());
        drivers.retire("owner", &mut None).await.unwrap();
        assert!(released(&drivers, "other").await);
        assert!(drivers.may_act("other").await.is_some());
    }

    #[tokio::test]
    async fn a_locked_use_admission_cancelled_before_its_guard_never_blocks_a_start() {
        let directory = tempfile::tempdir().unwrap();
        let drivers = locked_use_drivers(
            &directory,
            Some("echo 'covered 1'; echo unlocked; while read line; do :; done; echo 'ended owner_gone'"),
        );
        let mut admission = Box::pin(drivers.may_act("other"));
        std::future::poll_fn(|context| {
            assert!(std::future::Future::poll(admission.as_mut(), context).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        drop(admission);
        assert!(drivers.locked_use("owner", true).await);
    }

    #[tokio::test]
    async fn a_locked_use_start_cancelled_after_unlock_releases_the_mac() {
        let directory = tempfile::tempdir().unwrap();
        let drivers = locked_use_drivers(
            &directory,
            Some("echo 'covered 1'; echo unlocked; while read line; do :; done; echo 'ended owner_gone'"),
        );
        let mut start = Box::pin(drivers.locked_use("owner", true));
        std::future::poll_fn(|context| {
            assert!(std::future::Future::poll(start.as_mut(), context).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        let mut owned = None;
        for _ in 0..150 {
            owned = drivers.may_act("owner").await;
            if owned.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let mut owned = owned.expect("the guardian never unlocked");
        owned.settled = true;
        drop(owned);
        drop(start);
        assert!(released(&drivers, "other").await);
    }

    #[tokio::test]
    async fn a_locked_use_call_ending_after_its_worker_retired_never_blocks_a_start() {
        let directory = tempfile::tempdir().unwrap();
        let drivers = locked_use_drivers(
            &directory,
            Some("echo 'covered 1'; echo unlocked; while read line; do :; done; echo 'ended owner_gone'"),
        );
        let acting = drivers.may_act("other").await.unwrap();
        assert!(drivers.locked.retired("other").await);
        drop(acting);
        assert!(drivers.locked_use("owner", true).await);
    }

    #[tokio::test]
    async fn locked_use_refuses_to_start_while_a_call_is_acting() {
        let directory = tempfile::tempdir().unwrap();
        let drivers = locked_use_drivers(
            &directory,
            Some("echo 'covered 1'; echo unlocked; while read line; do :; done; echo 'ended owner_gone'"),
        );
        let mut acting = drivers.may_act("other").await.unwrap();
        assert!(!drivers.locked_use("owner", true).await);
        acting.settled = true;
        drop(acting);
        assert!(drivers.locked_use("owner", true).await);
        assert!(drivers.may_act("other").await.is_none());
    }

    #[tokio::test]
    async fn retiring_an_acting_worker_cannot_deadlock_a_locked_use_start() {
        let directory = tempfile::tempdir().unwrap();
        let drivers = Arc::new(locked_use_drivers(
            &directory,
            Some("echo 'covered 1'; echo unlocked; while read line; do :; done; echo 'ended owner_gone'"),
        ));
        let mut acting = drivers.may_act("other").await.unwrap();
        assert!(!drivers.locked_use("owner", true).await);
        tokio::time::timeout(Duration::from_secs(1), drivers.retire("other", &mut None))
            .await
            .expect("retire waited on a Locked Use start")
            .unwrap();
        acting.settled = true;
        drop(acting);
        assert!(drivers.locked_use("owner", true).await);
    }

    #[tokio::test]
    async fn locked_use_keeps_others_refused_until_the_retired_guardian_exits() {
        let directory = tempfile::tempdir().unwrap();
        let drivers = locked_use_drivers(
            &directory,
            Some("echo 'covered 1'; echo unlocked; while read line; do :; done; sleep 1; echo 'ended owner_gone'"),
        );
        let drivers = Arc::new(drivers);
        assert!(drivers.locked_use("owner", true).await);
        let retiring = tokio::spawn({
            let drivers = drivers.clone();
            async move { drivers.retire("owner", &mut None).await.is_ok() }
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!retiring.is_finished());
        assert!(drivers.may_act("other").await.is_none());
        assert!(!drivers.locked_use("other", false).await);
        assert!(retiring.await.unwrap());
        assert!(drivers.locked_use("other", false).await);
        assert!(drivers.may_act("other").await.is_some());
    }

    #[tokio::test]
    async fn locked_use_waits_until_an_unsettled_call_is_confirmed_stopped() {
        let directory = tempfile::tempdir().unwrap();
        let drivers = locked_use_drivers(
            &directory,
            Some("echo 'covered 1'; echo unlocked; while read line; do :; done; echo 'ended owner_gone'"),
        );
        drop(drivers.may_act("other").await.unwrap());
        assert!(!drivers.locked_use("owner", true).await);
        drivers.retire("other", &mut None).await.unwrap();
        assert!(drivers.locked_use("owner", true).await);
    }

    #[tokio::test]
    async fn a_stop_during_locked_use_startup_cancels_the_unlock() {
        let directory = tempfile::tempdir().unwrap();
        let drivers = Arc::new(locked_use_drivers(
            &directory,
            Some("echo 'covered 1'; sleep 0.5; echo unlocked; while read line; do :; done; echo 'ended owner_gone'"),
        ));
        let starting = tokio::spawn({
            let drivers = drivers.clone();
            async move { drivers.locked_use("owner", true).await }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        let record = directory.path().join("workers").join("owner");
        std::fs::create_dir_all(&record).unwrap();
        std::fs::write(record.join("stopped"), "").unwrap();
        drivers.retire("owner", &mut None).await.unwrap();
        assert!(!starting.await.unwrap());
        assert!(released(&drivers, "other").await);
        assert!(!drivers.locked_use("owner", true).await);
        assert!(drivers.may_act("other").await.is_some());
    }

    fn slow_exit_guardian(directory: &TempDir) -> (Drivers, PathBuf) {
        let exited = directory.path().join("exited");
        let drivers = locked_use_drivers(
            directory,
            Some(&format!(
                "echo 'covered 1'; sleep 0.3; echo unlocked; while read line; do :; done; sleep 0.3; touch '{}'; echo 'ended owner_gone'",
                exited.display()
            )),
        );
        (drivers, exited)
    }

    #[tokio::test]
    async fn a_stop_during_locked_use_startup_returns_after_the_guardian_exits() {
        let directory = tempfile::tempdir().unwrap();
        let (drivers, exited) = slow_exit_guardian(&directory);
        let drivers = Arc::new(drivers);
        let starting = tokio::spawn({
            let drivers = drivers.clone();
            async move { drivers.locked_use("owner", true).await }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        let record = directory.path().join("workers").join("owner");
        std::fs::create_dir_all(&record).unwrap();
        std::fs::write(record.join("stopped"), "").unwrap();
        drivers.retire("owner", &mut None).await.unwrap();
        assert!(exited.exists(), "stop returned before the guardian exited");
        assert!(!starting.await.unwrap());
        assert!(drivers.locked_use("other", false).await);
    }

    #[tokio::test]
    async fn a_cancelled_locked_use_start_releases_only_after_the_guardian_exits() {
        let directory = tempfile::tempdir().unwrap();
        let (drivers, exited) = slow_exit_guardian(&directory);
        let drivers = Arc::new(drivers);
        let starting = tokio::spawn({
            let drivers = drivers.clone();
            async move { drivers.locked_use("owner", true).await }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        starting.abort();
        let _ = starting.await;
        assert!(drivers.locked_use("other", true).await);
        assert!(drivers.locked.leave("other").await);
        assert!(exited.exists(), "released before the guardian exited");
        assert!(drivers.may_act("other").await.is_some());
    }

    #[tokio::test]
    async fn locked_use_ends_when_the_screen_locks_again() {
        let directory = tempfile::tempdir().unwrap();
        let drivers = locked_use_drivers(
            &directory,
            Some("echo 'covered 1'; echo unlocked; while read line; do :; done; echo 'ended owner_gone'"),
        );
        assert!(drivers.locked_use("owner", true).await);
        assert!(!drivers.locked_use("owner", true).await);
        assert!(released(&drivers, "other").await);
    }

    #[tokio::test]
    async fn a_cancelled_request_cannot_drop_a_held_workers_foreground_lock() {
        let directory = tempfile::tempdir().unwrap();
        let drivers = Arc::new(Drivers {
            workers: Mutex::new(BTreeMap::new()),
            calls: StdMutex::default(),
            tools: Vec::new(),
            binary: PathBuf::new(),
            verification_path: String::new(),
            records: directory.path().into(),
            machine: tempfile::tempfile().unwrap(),
            descriptor: directory.path().join("missing-runtime.json"),
            sidecar: Arc::new(StdMutex::new(None)),
            desktop_ready: Arc::new(|| true),
            show_setup: Arc::new(|| {}),
            leases: StdMutex::default(),
            desk: StdMutex::default(),
            clipboard_counts: StdMutex::default(),
            foreground: Arc::default(),
            foreground_owner: StdMutex::default(),
            closing: Default::default(),
            unconfirmed: StdMutex::default(),
            locked: idle_gatekeeper(),
            dispatched: StdMutex::default(),
            sweep: Mutex::new(()),
            ended: StdMutex::default(),
        });
        let request = |worker: &'static str| {
            let drivers = drivers.clone();
            tokio::spawn(async move {
                let deadline = Instant::now() + Duration::from_secs(5);
                assert!(drivers.take_foreground(worker, deadline).await);
                let _settle = Settle {
                    drivers: &drivers,
                    worker,
                };
                std::future::pending::<()>().await;
            })
        };
        let task = request("held");
        while drivers.foreground.try_lock().is_ok() {
            tokio::task::yield_now().await;
        }
        drivers.hold("held");
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert!(drivers.foreground.try_lock().is_err());
        drivers.retire("held", &mut None).await.unwrap();
        assert!(drivers.foreground.try_lock().is_ok());
        let task = request("free");
        while drivers.foreground.try_lock().is_ok() {
            tokio::task::yield_now().await;
        }
        task.abort();
        let _ = task.await;
        assert!(drivers.foreground.try_lock().is_ok());
    }
}
