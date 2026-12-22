use cua_driver_sdk::worker::{
    ChannelRequest, ChannelResponse, WorkerInitialization, PRIVATE_WORKER_PROTOCOL_VERSION,
};
use cua_driver_sdk::{ConfiguredDriverOptions, RuntimeAuthorizationOptions, SessionPermissionMode};
use serde_json::Value;
#[cfg(target_os = "macos")]
use std::os::fd::AsRawFd;
use std::{path::Path, process::Stdio, time::Duration};
#[cfg(target_os = "macos")]
use tokio::net::UnixStream;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    time::timeout,
};

#[cfg(target_os = "macos")]
/// macOS has no atomic close-on-exec socketpair, so a process spawned
/// between a driver's socketpair and its spawn would inherit the host end and
/// hold the channel open after we close ours. Driver launches, the
/// long-lived Locked Use guardian and its installer prompt spawn under this
/// lock. Short-lived helper spawns outside it can delay EOF only until they
/// exit.
pub(crate) fn spawn_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
#[cfg(target_os = "macos")]
const TRANSPORT_FD: i32 = 3;
pub(super) const DRIVER_VERSION: &str = "0.77.0";

trait Transport: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + Sync {}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + Sync> Transport for T {}

pub(super) struct Channel {
    child: Child,
    stream: Option<BufReader<Box<dyn Transport>>>,
    generation: String,
    next: u64,
    pub(super) pid: u32,
    pub(super) sent: bool,
    /// Set when a window read showed a payment method; the dispatch that made the read takes it.
    pub(super) payment_shown: bool,
}

impl Channel {
    fn command(binary: &Path, environment: &[(&str, &str)]) -> Result<(Command, String)> {
        let clock = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?;
        let generation = format!("{}-{}", std::process::id(), clock.as_nanos());
        let mut command = Command::new(binary);
        command
            .arg("__private-worker")
            .arg("--generation")
            .arg(&generation)
            .env_clear()
            .envs(environment.iter().copied())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        Ok((command, generation))
    }

    #[cfg(any(test, not(target_os = "macos")))]
    pub(super) async fn open_stdio(binary: &Path, environment: &[(&str, &str)]) -> Result<Self> {
        let (mut command, generation) = Self::command(binary, environment)?;
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let reader = child.stdout.take().ok_or("Missing worker stdout")?;
        let writer = child.stdin.take().ok_or("Missing worker stdin")?;
        Self::initialize(child, generation, tokio::io::join(reader, writer)).await
    }

    #[cfg(target_os = "macos")]
    pub(super) async fn open(
        binary: &Path,
        machine: &std::fs::File,
        environment: &[(&str, &str)],
    ) -> Result<Self> {
        let launch = spawn_lock();
        let (host, inherited) = std::os::unix::net::UnixStream::pair()?;
        let (mut command, generation) = Self::command(binary, environment)?;
        command
            .arg(format!("--transport-fd={TRANSPORT_FD}"))
            .stdin(Stdio::null())
            .stdout(Stdio::null());
        let source = inherited.as_raw_fd();
        let lock = machine.as_raw_fd();
        unsafe {
            command.pre_exec(move || {
                // Keep the same flock alive through exec and until the last driver exits,
                // even if the host dies before publishing the driver record.
                if libc::fcntl(lock, libc::F_DUPFD, TRANSPORT_FD + 1) < 0
                    || libc::dup2(source, TRANSPORT_FD) < 0
                    || libc::fcntl(TRANSPORT_FD, libc::F_SETFD, 0) < 0
                {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = command.spawn()?;
        drop(inherited);
        drop(launch);
        host.set_nonblocking(true)?;
        Self::initialize(child, generation, UnixStream::from_std(host)?).await
    }

    async fn initialize(
        child: Child,
        generation: String,
        stream: impl Transport + 'static,
    ) -> Result<Self> {
        let pid = child.id().ok_or("Driver exited at launch")?;
        let mut channel = Self {
            child,
            stream: Some(BufReader::new(Box::new(stream))),
            generation,
            next: 0,
            sent: false,
            payment_shown: false,
            pid,
        };
        let initialization = serde_json::to_value(WorkerInitialization {
            configured_driver: ConfiguredDriverOptions {
                claude_code_compatibility: false,
                authorization: RuntimeAuthorizationOptions {
                    allowed_modes: vec![SessionPermissionMode::Standard],
                    compatibility_mode: SessionPermissionMode::Standard,
                    compatibility_capability_manifest_path: None,
                    compatibility_bounded_manifest_path: None,
                    unrestricted_acknowledged: false,
                    max_session_ttl_seconds: 3600,
                    max_idle_ttl_seconds: 900,
                },
            },
            host_bundle_id: "io.hyperneo.app".into(),
        })?;
        let ready = timeout(
            Duration::from_secs(10),
            channel.request("initialize", Some(initialization)),
        )
        .await
        .unwrap_or_else(|_| Err("Driver startup timed out".into()));
        let ready = ready.and_then(|ready| {
            if ready["metadata"]["driver_version"] == DRIVER_VERSION {
                Ok(())
            } else {
                Err("Driver version validation failed".into())
            }
        });
        if let Err(error) = ready {
            channel.close().await?;
            return Err(error);
        }
        Ok(channel)
    }

    pub(super) async fn request(
        &mut self,
        operation: &str,
        arguments: Option<Value>,
    ) -> Result<Value> {
        self.send(operation, None, arguments).await
    }

    pub(super) async fn call(&mut self, name: &str, arguments: Option<Value>) -> Result<Value> {
        let result = self.send("call", Some(name.to_owned()), arguments).await;
        if let (Ok(body), "get_window_state") = (&result, name) {
            self.payment_shown |=
                super::commitment::payment_method_shown(&body["structuredContent"]);
        }
        result
    }

    async fn send(
        &mut self,
        operation: &str,
        name: Option<String>,
        arguments: Option<Value>,
    ) -> Result<Value> {
        self.sent = false;
        let stream = self.stream.as_mut().ok_or("Driver channel closed")?;
        let request = ChannelRequest {
            protocol_version: PRIVATE_WORKER_PROTOCOL_VERSION,
            request_id: self.next,
            generation: self.generation.clone(),
            operation: operation.into(),
            name,
            arguments,
            session_handle: None,
        };
        self.next += 1;
        let mut line = serde_json::to_vec(&request)?;
        line.push(b'\n');
        stream.get_mut().write_all(&line).await?;
        self.sent = true;
        let mut reply = String::new();
        // Room for a full-window Retina screenshot.
        (&mut *stream).take(8 << 20).read_line(&mut reply).await?;
        let response: ChannelResponse = serde_json::from_str(&reply)?;
        if response.request_id != request.request_id || response.generation != self.generation {
            return Err("Driver response does not match its request".into());
        }
        if !response.ok {
            return Err(response
                .error_code
                .unwrap_or_else(|| "driver_error".into())
                .into());
        }
        Ok(response.result.unwrap_or(Value::Null))
    }

    pub(super) fn running(&mut self) -> bool {
        self.stream.is_some() && matches!(self.child.try_wait(), Ok(None))
    }

    #[cfg(test)]
    pub(super) fn drop_stream(&mut self) {
        self.stream.take();
    }

    #[cfg(windows)]
    pub(super) async fn terminate(mut self) {
        self.stream.take();
        let _ = self.child.start_kill();
        let _ = self.child.wait().await;
    }

    pub(super) async fn close(&mut self) -> Result<()> {
        self.stream.take();
        match timeout(Duration::from_secs(2), self.child.wait()).await {
            Ok(status) => { status?; }
            Err(_) => {
                self.child.start_kill()?;
                timeout(Duration::from_secs(2), self.child.wait())
                    .await
                    .map_err(|_| "stop_unconfirmed: driver did not exit")??;
            }
        }
        Ok(())
    }
}
