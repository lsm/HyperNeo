use super::commitment;
use serde_json::{json, Value};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::Semaphore,
    task::JoinSet,
    time::{timeout, timeout_at, Instant},
};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    process::Child,
    sync::{Arc, Mutex},
    time::Duration,
};

/// Which part of the page a step, delete or account card approved, as the daemon compares it.
#[derive(serde::Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) enum CardCompare {
    View,
    Values,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Request {
    pub(super) action: String,
    #[serde(default)]
    pub(super) worker: String,
    pub(super) call_ids: Option<Vec<String>>,
    pub(super) work_dir: Option<PathBuf>,
    pub(super) tool: Option<String>,
    pub(super) arguments: Option<Value>,
    pub(super) instance: Option<Value>,
    pub(super) call_id: Option<String>,
    pub(super) approved_card: Option<String>,
    pub(super) step_plan: Option<Value>,
    pub(super) card_compare: Option<CardCompare>,
    pub(super) dispatch_by_ms: Option<u64>,
    /// What the approved clipboard card showed; sent by the daemon, never by the worker.
    pub(super) expected_change_count: Option<isize>,
    pub(super) destination: Option<PathBuf>,
    /// Bundle ids the daemon's human approved for this worker's todo. A dispatch may act only on these.
    pub(super) apps: Option<Vec<String>>,
    /// The todo this call works for, and every todo that may still use the desktop.
    pub(super) todo: Option<String>,
    pub(super) todos: Option<Vec<String>>,
    /// Todos the daemon ended since it last confirmed them.
    pub(super) ended: Option<Vec<String>>,
    /// The call's matter, and the apps the daemon recorded a payment method for in it.
    pub(super) matter: Option<String>,
    pub(super) payment_seen: Option<Vec<String>>,
    /// What an approved payment card showed; the input is sent only while the page still shows it.
    pub(super) payment_facts: Option<Value>,
    /// The effect the worker stated for its input, and the kind of card a human approved.
    pub(super) effect: Option<commitment::Effect>,
    pub(super) card_kind: Option<commitment::Card>,
    /// Whole task: the sites each browser may act on, by bundle id; sent by the daemon, never by the worker.
    pub(super) task_grant: Option<BTreeMap<String, Vec<String>>>,
}

impl Request {
    pub(super) fn check_scope(&self, app: &Value) -> Result<(), &'static str> {
        if app == "io.hyperneo.app" {
            return Err("app_not_grantable");
        }
        let id = app.as_str().ok_or("app_not_in_todo_scope")?;
        self.apps.iter().flatten().any(|name| name.eq_ignore_ascii_case(id))
            .then_some(()).ok_or("app_not_in_todo_scope")
    }

    pub(super) fn sites(&self, app: &Value) -> Option<commitment::Sites> {
        let id = app.as_str()?;
        let (_, sites) = self.task_grant.as_ref()?.iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(id))?;
        let paid = self.payment_facts.as_ref()
            .filter(|_| self.card_kind == Some(commitment::Card::Payment))
            .and_then(|facts| commitment::https_origin(facts["address"].as_str()?));
        Some(commitment::Sites { listed: sites.clone(), paid })
    }
}

pub(super) const WILDCARD: &str = "*";

/// The host supplies the verified identity, wildcard eligibility and protected store.
pub(super) fn check_grant(
    app: &str,
    requirement: &str,
    wildcard: bool,
    has_grant: impl Fn(&str, &str) -> Result<bool, &'static str>,
) -> Result<(), &'static str> {
    if app.eq_ignore_ascii_case("io.hyperneo.app") {
        return Err("app_not_grantable");
    }
    if has_grant(&format!("all\n{requirement}"), app)?
        || (wildcard && has_grant(WILDCARD, WILDCARD)?)
    {
        Ok(())
    } else {
        Err("app_action_not_authorized")
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Advert {
    pid: u64,
    started_at: u64,
}

// The transport supplies the peer PID. Never take it from the request.
pub(super) fn authorized(
    peer: u32,
    sidecar: &Mutex<Option<Child>>,
    descriptor: &Path,
    started_seconds: impl FnOnce(u32) -> Option<u64>,
) -> bool {
    if sidecar
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|child| child.id() == peer)
    {
        return true;
    }
    let Ok(raw) = std::fs::read(descriptor) else {
        return false;
    };
    let Ok(advert) = serde_json::from_slice::<Advert>(&raw) else {
        return false;
    };
    if advert.pid != u64::from(peer) {
        return false;
    }
    let advertised = advert.started_at / 1000;
    let Some(started) = started_seconds(peer) else {
        return false;
    };
    started <= advertised && started + 60 >= advertised
}

pub(super) const CONTROL_READ: Duration = Duration::from_secs(3);

pub(super) trait Handler<S>: Send + Sync + 'static {
    fn admit(&self, stream: &S) -> bool;
    fn request(&self, request: Request, read_by: Instant) -> impl std::future::Future<
        Output = Result<Value, Box<dyn std::error::Error + Send + Sync>>,
    > + Send;
    fn disconnected(&self, key: (String, String));
}

pub(super) async fn serve<S>(
    state: Arc<impl Handler<S>>,
    mut accept: impl AsyncFnMut() -> std::io::Result<S>,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let mut requests = JoinSet::new();
    // Keep room at the control socket for a stop while dispatches wait on worker slots.
    let work = Arc::new(Semaphore::new(16));
    loop {
        let mut stream = match accept().await {
            Ok(stream) => stream,
            Err(error) => {
                log::warn!("Desktop control accept failed: {error}");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        while requests.try_join_next().is_some() {}
        if requests.len() >= 32 {
            let _ = timeout(
                Duration::from_secs(2),
                stream.write_all(b"{\"ok\": false, \"error\": \"desktop_busy\"}\n"),
            )
            .await;
            continue;
        }
        let state = state.clone();
        let work = work.clone();
        let read_by = Instant::now() + CONTROL_READ;
        requests.spawn(async move {
            let authorized = state.admit(&stream);
            let (input, mut output) = tokio::io::split(stream);
            if !authorized {
                let _ = timeout(
                    Duration::from_secs(2),
                    output.write_all(b"{\"ok\": false, \"error\": \"not_daemon\"}\n"),
                )
                .await;
                return;
            }
            let mut line = String::new();
            let mut reader = BufReader::new(input.take(1 << 20));
            let read = timeout_at(read_by, reader.read_line(&mut line)).await;
            if !matches!(read, Ok(Ok(_))) {
                return;
            }
            let result = if !line.ends_with('\n') && line.len() == 1 << 20 {
                Err("request_too_large".into())
            } else if !line.ends_with('\n') {
                return;
            } else {
                match serde_json::from_str::<Request>(&line) {
                    Ok(request) if matches!(request.action.as_str(), "stop" | "cancelTurn" | "endTodos") => {
                        state.request(request, read_by).await
                    }
                    Ok(request) => match work.try_acquire() {
                        Ok(_permit) => {
                            // A daemon that closed the connection, or restarted, no longer waits for this call.
                            let key = request.call_id.clone()
                                .filter(|_| request.action == "dispatch")
                                .map(|id| (request.worker.clone(), id));
                            let run = state.request(request, read_by);
                            tokio::pin!(run);
                            let mut rest = [0u8; 1];
                            tokio::select! {
                                result = &mut run => result,
                                _ = reader.read(&mut rest), if key.is_some() => {
                                    state.disconnected(key.unwrap());
                                    run.await
                                }
                            }
                        }
                        Err(_) => Err("desktop_busy".into()),
                    },
                    Err(error) => Err(error.into()),
                }
            };
            let response = match result {
                Ok(result) => json!({"ok": true, "result": result}),
                Err(error) => json!({"ok": false, "error": error.to_string()}),
            };
            let _ = timeout(
                Duration::from_secs(2),
                output.write_all(format!("{response}\n").as_bytes()),
            )
            .await;
        });
    }
}
