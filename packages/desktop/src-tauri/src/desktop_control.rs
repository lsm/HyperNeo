use super::host::{self, Handler, Request};
use serde_json::{json, Value};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tokio::{task::JoinHandle, time::Instant};

pub struct Control {
    task: JoinHandle<()>,
    endpoint: PathBuf,
    _lock: fs::File,
}

#[cfg(windows)]
#[path = "desktop_windows.rs"]
mod windows;

struct Portable(PathBuf, #[cfg(windows)] windows::Desktop);

impl Control {
    pub async fn setup(root: &Path) -> io::Result<Self> {
        let dir = root.join("desktop");
        platform::prepare(&dir)?;
        let lock = fs::File::options()
            .create(true)
            .read(true)
            .append(true)
            .open(dir.join("control.lock"))?;
        lock.try_lock()?;
        let endpoint = dir.join("control");
        let state = Arc::new(Portable(
            root.join("runtime.json"),
            #[cfg(windows)]
            windows::Desktop::default(),
        ));
        let task = platform::listen(&endpoint, state)?;
        Ok(Self {
            task,
            endpoint,
            _lock: lock,
        })
    }

    pub async fn shutdown(&self) {
        self.task.abort();
        let _ = fs::remove_file(&self.endpoint);
    }
}

impl Handler<platform::Stream> for Portable {
    fn admit(&self, stream: &platform::Stream) -> bool {
        // The shell reaps its child independently. Require the live daemon advert
        // even for the bundled sidecar instead of trusting a possibly reused PID.
        platform::peer(stream)
            .is_some_and(|pid| host::authorized(pid, &Mutex::new(None), &self.0, platform::started))
    }

    async fn request(
        &self,
        req: Request,
        _: Instant,
    ) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
        #[cfg(windows)]
        if req.action != "build" {
            return Ok(self.1.request(req).await);
        }
        match req.action.as_str() {
            "build" => Ok(json!({
                "version": env!("CARGO_PKG_VERSION"),
                "commit": option_env!("HYPERNEO_BUILD_COMMIT"),
                "features": if cfg!(windows) { &["commitmentGate", "endTodos", "paymentSeen"][..] } else { &["controlOnly"][..] },
            })),
            "stop" | "cancelTurn" | "status" => Ok(json!({"state":"stopped"})),
            "resolve" => Ok(json!({"call_id": req.call_id, "reason": "guards_unavailable"})),
            "dispatch" => Ok(json!({
                "call_id": req.call_id, "decision": "refused", "dispatched": false,
                "reason": "guards_unavailable", "bundle_id": null, "class": null,
            })),
            _ => Err("guards_unavailable".into()),
        }
    }

    fn disconnected(&self, _key: (String, String)) {
        #[cfg(windows)]
        self.1.cancel(_key);
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt};
    pub(super) type Stream = tokio::net::UnixStream;

    pub(super) fn prepare(dir: &Path) -> io::Result<()> {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
        let meta = dir.symlink_metadata()?;
        if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o022 != 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(())
    }

    pub(super) fn listen(path: &Path, state: Arc<Portable>) -> io::Result<JoinHandle<()>> {
        if path
            .symlink_metadata()
            .is_ok_and(|m| m.file_type().is_socket())
        {
            fs::remove_file(path)?;
        }
        let listener = tokio::net::UnixListener::bind(path)?;
        Ok(tokio::spawn(async move {
            host::serve(state, async move || {
                listener.accept().await.map(|(stream, _)| stream)
            })
            .await
        }))
    }

    pub(super) fn peer(stream: &Stream) -> Option<u32> {
        let creds = stream.peer_cred().ok()?;
        (creds.uid() == unsafe { libc::geteuid() }).then_some(creds.pid()?.try_into().ok()?)
    }

    pub(super) fn started(pid: u32) -> Option<u64> {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        // Field 22 follows the parenthesized command, which may contain spaces and ')'.
        let ticks: u64 = stat
            .rsplit_once(')')?
            .1
            .split_whitespace()
            .nth(19)?
            .parse()
            .ok()?;
        let hz = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) }).ok()?;
        let boot: u64 = fs::read_to_string("/proc/stat")
            .ok()?
            .lines()
            .find_map(|line| line.strip_prefix("btime "))?
            .parse()
            .ok()?;
        boot.checked_add(ticks.checked_div(hz)?)
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::os::windows::io::AsRawHandle;
    use tokio::net::windows::named_pipe::ServerOptions;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME},
        System::{Pipes::GetNamedPipeClientProcessId, Threading::*},
    };
    pub(super) type Stream = tokio::net::windows::named_pipe::NamedPipeServer;

    pub(super) fn prepare(dir: &Path) -> io::Result<()> {
        fs::create_dir_all(dir)
    }

    pub(super) fn listen(path: &Path, state: Arc<Portable>) -> io::Result<JoinHandle<()>> {
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(io::Error::other)?;
        let id = format!("{:032x}", u128::from_le_bytes(bytes));
        let name = format!(r"\\.\pipe\hyperneo-control-{id}");
        let mut server = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&name)?;
        let pending = path.with_extension(&id);
        use io::Write;
        fs::File::create_new(&pending)?.write_all(id.as_bytes())?;
        if let Err(error) = fs::rename(&pending, path) {
            let _ = fs::remove_file(pending);
            return Err(error);
        }
        Ok(tokio::spawn(async move {
            host::serve(state, async move || {
                server.connect().await?;
                let next = ServerOptions::new().create(&name)?;
                Ok(std::mem::replace(&mut server, next))
            })
            .await
        }))
    }

    pub(super) fn peer(stream: &Stream) -> Option<u32> {
        let mut pid = 0;
        (unsafe { GetNamedPipeClientProcessId(stream.as_raw_handle(), &mut pid) } != 0)
            .then_some(pid)
    }

    pub(super) fn started(pid: u32) -> Option<u64> {
        (birth(pid)? / 10_000_000).checked_sub(11_644_473_600)
    }

    pub(super) fn birth(pid: u32) -> Option<u64> {
        let mut times = [FILETIME::default(); 4];
        let [created, exit, kernel, user] = &mut times;
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return None;
            }
            let ok = GetProcessTimes(process, created, exit, kernel, user);
            CloseHandle(process);
            if ok == 0 {
                return None;
            }
        }
        let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        Some(ticks)
    }
}
