use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::{Duration, Instant};

pub(crate) struct LockedUse {
    stdin: ChildStdin,
}

impl LockedUse {
    pub(crate) fn keep_alive(&mut self) -> std::io::Result<()> {
        writeln!(self.stdin, "alive")
    }
}

fn start(guardian: &Path, idle_seconds: u32, relock: fn()) -> std::io::Result<(LockedUse, Events)> {
    let spawn = super::channel::spawn_lock();
    let mut child = Command::new(guardian)
        .arg(idle_seconds.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    drop(spawn);
    let stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let (lines, watch) = mpsc::unbounded_channel();
    std::thread::spawn(move || {
        let mut covered = false;
        let mut ended = false;
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            covered |= line.starts_with("covered ");
            ended = line.starts_with("ended ");
            log::info!("Locked Use guardian: {line}");
            let _ = lines.send(GuardianEvent::Line(line));
        }
        let clean = child.wait().is_ok_and(|status| {
            ended && (status.success() || (!covered && status.code() == Some(2)))
        });
        if !clean {
            relock();
        }
        let _ = lines.send(GuardianEvent::Exited { crashed: !clean });
    });
    Ok((LockedUse { stdin }, watch))
}

const IDLE_SECONDS: u32 = 120;
const UNLOCK: Duration = Duration::from_secs(15);
const RELEASE: Duration = Duration::from_secs(15);
const LOCK_CHECK: Duration = Duration::from_millis(250);
const RESUME: Duration = Duration::from_secs(60);
pub(super) const SCREEN_LOCKED: &str = "screen_locked";
pub(super) const DESKTOP_BUSY: &str = "desktop_busy";
pub(super) const LOCKED_USE_PAUSED: &str = "locked_use_paused";
const SCREEN_LOCKED_MESSAGE: &str = "The Mac is locked and HyperNeo Desktop could not unlock it with Locked Use. Call again once; if screen_locked comes back, Locked Use is not set up or was stopped, so report it to Neo and wait for the human to unlock the Mac.";

type GateReply = Result<Grant, Refusal>;

#[derive(Debug, PartialEq)]
pub(super) struct Refusal {
    pub(super) reason: &'static str,
    pub(super) message: Option<String>,
}

impl From<&'static str> for Refusal {
    fn from(reason: &'static str) -> Self {
        let message = (reason == SCREEN_LOCKED).then(|| SCREEN_LOCKED_MESSAGE.to_owned());
        Self { reason, message }
    }
}

impl Refusal {
    fn paused(wait: Duration) -> Self {
        let minutes = wait.as_secs().div_ceil(60).max(1);
        let unit = if minutes == 1 { "minute" } else { "minutes" };
        Self {
            reason: LOCKED_USE_PAUSED,
            message: Some(format!("Locked Use is paused for {minutes} more {unit} after HyperNeo Desktop restarted or the owner used the Mac. Call again then; no one needs to unlock the Mac.")),
        }
    }
}

#[derive(Clone)]
pub(super) struct Call(pub(super) watch::Receiver<bool>);

impl Call {
    pub(super) fn stopped(call: &Option<Self>) -> bool {
        call.as_ref().is_some_and(|call| *call.0.borrow())
    }

    pub(super) async fn cancelled(call: &mut Option<Self>) {
        if let Some(Self(revoked)) = call {
            let _ = revoked.wait_for(|value| *value).await;
        } else {
            std::future::pending::<()>().await;
        }
    }
}

/// The one owner of this Mac's Locked Use state. Every start, act, call end, hold, retire
/// and guardian event is a message it handles in order, and only it starts the guardian.
#[derive(Clone)]
pub(crate) struct Gatekeeper {
    messages: mpsc::UnboundedSender<Message>,
}

enum Message {
    Cleanup(oneshot::Sender<bool>),
    Shutdown(oneshot::Sender<bool>),
    Gate {
        request: Pending,
        locked: bool,
    },
    Receipt {
        worker: String,
        ticket: u64,
        claimed: bool,
    },
    Act {
        ticket: Option<u64>,
        call: Option<Call>,
        worker: String,
        reply: oneshot::Sender<Option<Acting>>,
    },
    Done {
        worker: String,
        id: u64,
        settled: bool,
    },
    Hold {
        worker: String,
    },
    Release {
        worker: String,
        retired: bool,
        stop: bool,
        reply: oneshot::Sender<()>,
    },
}

enum GuardianEvent {
    Line(String),
    Exited { crashed: bool },
}

type Events = mpsc::UnboundedReceiver<GuardianEvent>;
type LockState = fn() -> Option<bool>;
type IdleClock = fn() -> f64;

enum State {
    Idle,
    /// A timestamp allows suppression to clear after a quiet minute.
    Suppressed {
        wait_for_lock: bool,
        since: Option<Instant>,
    },
    Starting {
        pending: Vec<Pending>,
        covered: bool,
        guardian: LockedUse,
        lines: Events,
        until: Instant,
    },
    Owned {
        workers: BTreeMap<String, Member>,
        guardian: LockedUse,
        lines: Events,
    },
    /// The guardian's input is closed; it stays here until the guardian process exits.
    Releasing {
        workers: BTreeSet<String>,
        lines: Events,
    },
}

/// A call's admission to act, built by the actor. Settled until the caller receives it, so a
/// cancelled admission only ends; dropped unsettled after that, it blocks new starts until a
/// confirmed retire.
pub(crate) struct Acting {
    messages: mpsc::UnboundedSender<Message>,
    worker: String,
    id: u64,
    pub(crate) settled: bool,
}

impl Drop for Acting {
    fn drop(&mut self) {
        let _ = self.messages.send(Message::Done {
            worker: std::mem::take(&mut self.worker),
            id: self.id,
            settled: self.settled,
        });
    }
}

/// A yes to a gate. One that hands over the Mac returns it to the actor unless received.
pub(crate) struct Grant {
    ticket: u64,
    handback: Option<(mpsc::UnboundedSender<Message>, String)>,
    claimed: bool,
}

impl Drop for Grant {
    fn drop(&mut self) {
        if let Some((messages, worker)) = self.handback.take() {
            let _ = messages.send(Message::Receipt {
                worker,
                ticket: self.ticket,
                claimed: self.claimed,
            });
        }
    }
}

struct Member {
    ticket: u64,
    // Until one caller claims admission, count grants still in transit.
    outstanding: Option<usize>,
}

struct Pending {
    worker: String,
    call: Option<Call>,
    reply: oneshot::Sender<GateReply>,
}

impl Pending {
    fn join(
        self,
        workers: &mut BTreeMap<String, Member>,
        ids: &mut u64,
        own: &mpsc::WeakUnboundedSender<Message>,
        enabled: &impl Fn(&str) -> bool,
    ) {
        if Call::stopped(&self.call) || self.reply.is_closed() || !enabled(&self.worker) {
            return;
        }
        let member = workers.entry(self.worker.clone()).or_insert_with(|| {
            *ids += 1;
            Member {
                ticket: *ids,
                outstanding: Some(0),
            }
        });
        let handback = member.outstanding.as_mut().and_then(|count| {
            *count += 1;
            own.upgrade().map(|messages| (messages, self.worker))
        });
        let _ = self.reply.send(Ok(Grant {
            ticket: member.ticket,
            handback,
            claimed: false,
        }));
    }
}

impl Gatekeeper {
    pub(crate) fn new(
        guardian: PathBuf,
        enabled: impl Fn(&str) -> bool + Send + 'static,
        probes: Option<(LockState, IdleClock)>,
        previous_unclean: bool,
    ) -> (Self, impl std::future::Future<Output = ()> + Send) {
        let (messages, inbox) = mpsc::unbounded_channel();
        let own = messages.downgrade();
        (
            Self { messages },
            run(inbox, own, guardian, enabled, probes, previous_unclean),
        )
    }

    pub(super) async fn cleanup_allowed(&self) -> bool {
        let (reply, receive) = oneshot::channel();
        self.messages.send(Message::Cleanup(reply)).is_ok() && receive.await.unwrap_or(false)
    }

    pub(super) async fn shutdown(&self) -> bool {
        let (reply, answer) = oneshot::channel();
        self.messages.send(Message::Shutdown(reply)).is_ok()
            && matches!(tokio::time::timeout(RELEASE, answer).await, Ok(Ok(true)))
    }

    pub(super) async fn gate(
        &self,
        worker: &str,
        locked: bool,
        call: Option<Call>,
    ) -> Result<u64, Refusal> {
        let (reply, answer) = oneshot::channel();
        let gate = Message::Gate {
            request: Pending {
                worker: worker.to_owned(),
                call,
                reply,
            },
            locked,
        };
        if self.messages.send(gate).is_err() {
            return Err(SCREEN_LOCKED.into());
        }
        let mut grant = answer.await.unwrap_or(Err(SCREEN_LOCKED.into()))?;
        grant.claimed = true;
        Ok(grant.ticket)
    }

    pub(crate) async fn act(
        &self,
        worker: &str,
        ticket: Option<u64>,
        call: Option<Call>,
    ) -> Option<Acting> {
        let (reply, answer) = oneshot::channel();
        let act = Message::Act {
            ticket,
            call,
            worker: worker.to_owned(),
            reply,
        };
        self.messages.send(act).ok()?;
        let mut acting = answer.await.ok()??;
        acting.settled = false;
        Some(acting)
    }

    pub(crate) fn hold(&self, worker: &str) {
        let _ = self.messages.send(Message::Hold {
            worker: worker.to_owned(),
        });
    }

    /// Clear a confirmed driver's marks and leave the session.
    pub(crate) async fn retired(&self, worker: &str) -> bool {
        self.wait_for_release(worker, true, false).await
    }

    pub(super) async fn cancel_turn(&self, worker: &str) -> bool {
        self.wait_for_release(worker, false, true).await
    }

    pub(super) async fn leave(&self, worker: &str) -> bool {
        self.wait_for_release(worker, false, false).await
    }

    async fn wait_for_release(&self, worker: &str, retired: bool, stop: bool) -> bool {
        let (reply, answer) = oneshot::channel();
        let release = Message::Release {
            worker: worker.to_owned(),
            retired,
            stop,
            reply,
        };
        self.messages.send(release).is_ok()
            && tokio::time::timeout(RELEASE, answer)
                .await
                .is_ok_and(|done| done.is_ok())
    }
}

fn release(state: State) -> State {
    match state {
        State::Starting { pending, lines, .. } => State::Releasing {
            workers: pending.into_iter().map(|p| p.worker).collect(),
            lines,
        },
        State::Owned { workers, lines, .. } => State::Releasing {
            workers: workers.into_keys().collect(),
            lines,
        },
        other => other,
    }
}

fn depart(mut state: State, worker: &str, stop: bool) -> State {
    match &mut state {
        State::Starting { pending, .. } if pending.iter().any(|p| p.worker == worker) => {
            if (!stop || pending[0].worker != worker) && pending.iter().any(|p| p.worker != worker)
            {
                pending.retain(|p| p.worker != worker);
                return state;
            }
        }
        State::Owned { workers, .. } if workers.contains_key(worker) => {
            if !stop && workers.len() > 1 {
                workers.remove(worker);
                return state;
            }
        }
        _ => return state,
    }
    release(state)
}

pub(super) fn opens_setup(reason: &str) -> bool {
    reason.starts_with("locked_use_") && reason != LOCKED_USE_PAUSED
}

fn setup_refusal(reasons: &str) -> &'static str {
    reasons
        .split_ascii_whitespace()
        .find_map(|reason| match reason {
            "not_installed" => Some("locked_use_not_installed"),
            "accessibility_required" => Some("locked_use_accessibility_required"),
            "input_monitoring_required" => Some("locked_use_input_monitoring_required"),
            _ => None,
        })
        .unwrap_or(SCREEN_LOCKED)
}

fn startup_state(
    locked: Option<bool>,
    previous_unclean: bool,
    quiet: bool,
    now: Instant,
) -> State {
    if !previous_unclean && (locked == Some(false) || (locked == Some(true) && quiet)) {
        return State::Idle;
    }
    let confirmed_locked = locked == Some(true);
    State::Suppressed {
        wait_for_lock: previous_unclean && !confirmed_locked,
        since: (confirmed_locked && !previous_unclean).then_some(now),
    }
}

fn suppressed(wait_for_lock: bool, since: Option<Instant>) -> State {
    log::info!("Locked Use suppressed");
    State::Suppressed {
        wait_for_lock,
        since,
    }
}

fn observe_lock(
    state: State,
    locked: Option<bool>,
    idle: Option<IdleClock>,
    unlock_required: &mut bool,
) -> State {
    match (state, locked) {
        (
            State::Suppressed {
                since: Some(since), ..
            },
            Some(true),
        ) if since.elapsed() >= RESUME
            && idle.is_some_and(|read| read() >= RESUME.as_secs_f64()) =>
        {
            log::info!("Locked Use suppression cleared after idle");
            State::Idle
        }
        (State::Suppressed { since, .. }, Some(true)) => State::Suppressed {
            wait_for_lock: false,
            since,
        },
        (
            State::Suppressed {
                wait_for_lock: false,
                ..
            },
            Some(false),
        ) => {
            *unlock_required = false;
            log::info!("Locked Use suppression cleared after unlock");
            State::Idle
        }
        (state, _) => state,
    }
}

async fn run(
    mut inbox: mpsc::UnboundedReceiver<Message>,
    own: mpsc::WeakUnboundedSender<Message>,
    path: PathBuf,
    enabled: impl Fn(&str) -> bool,
    probes: Option<(LockState, IdleClock)>,
    mut unlock_required: bool,
) {
    let lock_state = probes.map(|(lock_state, _)| lock_state);
    let idle = probes.map(|(_, idle)| idle);
    let mut state = lock_state.map_or(State::Idle, |read| {
        let quiet = idle.is_some_and(|read| read() >= RESUME.as_secs_f64());
        startup_state(read(), unlock_required, quiet, Instant::now())
    });
    if matches!(state, State::Suppressed { .. }) && !unlock_required {
        log::info!(
            "Locked Use suppressed at startup: waiting for quiet period and confirmed lock state"
        );
    }
    let mut owner_input = false;
    let mut blocked = BTreeSet::new();
    let mut acting: BTreeMap<String, BTreeSet<u64>> = BTreeMap::new();
    let mut ids = 0u64;
    let mut idle_ticket = 0;
    let mut waiting: Vec<oneshot::Sender<()>> = Vec::new();
    loop {
        let (message, line) = match &mut state {
            State::Idle => (inbox.recv().await, None),
            State::Suppressed { .. } => tokio::select! {
                message = inbox.recv() => (message, None),
                _ = tokio::time::sleep(LOCK_CHECK), if lock_state.is_some() => {
                    state = observe_lock(state, lock_state.and_then(|read| read()), idle, &mut unlock_required);
                    continue;
                }
            },
            State::Starting { lines, until, .. } => {
                let until = *until;
                tokio::select! {
                    biased;
                    line = lines.recv() => (None, Some(line)),
                    _ = tokio::time::sleep_until(until) => {
                        state = release(state);
                        continue;
                    }
                    message = inbox.recv() => (message, None),
                }
            }
            State::Owned { lines, .. } | State::Releasing { lines, .. } => tokio::select! {
                biased;
                line = lines.recv() => (None, Some(line)),
                message = inbox.recv() => (message, None),
            },
        };
        if let Some(line) = line {
            state = match (state, line) {
                (
                    State::Starting {
                        pending,
                        covered,
                        guardian,
                        lines,
                        until,
                    },
                    Some(GuardianEvent::Line(line)),
                ) => {
                    if line == "unlocked" && covered {
                        let mut workers = BTreeMap::new();
                        for request in pending {
                            request.join(&mut workers, &mut ids, &own, &enabled);
                        }
                        let empty = workers.is_empty();
                        let owned = State::Owned {
                            workers,
                            guardian,
                            lines,
                        };
                        if empty {
                            release(owned)
                        } else {
                            owned
                        }
                    } else if let Some(reasons) = line.strip_prefix("ended ") {
                        for request in pending {
                            let _ = request.reply.send(Err(setup_refusal(reasons).into()));
                        }
                        State::Releasing {
                            workers: BTreeSet::new(),
                            lines,
                        }
                    } else {
                        let covered = line
                            .strip_prefix("covered ")
                            .map_or(covered, |n| n.parse::<usize>().is_ok_and(|count| count > 0));
                        let starting = State::Starting {
                            pending,
                            covered,
                            guardian,
                            lines,
                            until,
                        };
                        if line == "unlocked" || line == "owner_input" || line == "ending" {
                            owner_input |= line == "owner_input";
                            release(starting)
                        } else {
                            starting
                        }
                    }
                }
                (state, Some(GuardianEvent::Line(line))) => {
                    owner_input |= line == "owner_input";
                    if owner_input
                        || line == "ending"
                        || line.starts_with("ended ")
                        || line == "covered 0"
                    {
                        release(state)
                    } else {
                        state
                    }
                }
                (state, event) => {
                    let crashed = !matches!(event, Some(GuardianEvent::Exited { crashed: false }));
                    drop(release(state));
                    ids += 1;
                    idle_ticket = ids;
                    let state = if crashed {
                        unlock_required = true;
                        observe_lock(
                            suppressed(true, None),
                            lock_state.and_then(|read| read()),
                            idle,
                            &mut unlock_required,
                        )
                    } else if owner_input {
                        suppressed(false, Some(Instant::now()))
                    } else {
                        State::Idle
                    };
                    owner_input = false;
                    for reply in waiting.drain(..) {
                        let _ = reply.send(());
                    }
                    state
                }
            };
            continue;
        }
        let Some(message) = message else {
            return;
        };
        state = match message {
            Message::Cleanup(reply) => {
                let _ = reply.send(
                    acting.is_empty()
                        && blocked.is_empty()
                        && matches!(state, State::Idle | State::Owned { .. }),
                );
                state
            }
            Message::Shutdown(reply) => {
                inbox.close();
                let mut confirmed = !unlock_required;
                if let State::Releasing { mut lines, .. } = release(state) {
                    loop {
                        match lines.recv().await {
                            Some(GuardianEvent::Line(_)) => continue,
                            Some(GuardianEvent::Exited { crashed: false }) => break,
                            _ => {
                                confirmed = false;
                                break;
                            }
                        }
                    }
                }
                let _ = reply.send(confirmed);
                return;
            }
            Message::Gate { request, locked } => match if matches!(state, State::Suppressed { .. })
            {
                observe_lock(
                    state,
                    lock_state.map_or(Some(locked), |read| read()),
                    idle,
                    &mut unlock_required,
                )
            } else {
                state
            } {
                state if Call::stopped(&request.call) || request.reply.is_closed() => {
                    let _ = request.reply.send(Err(SCREEN_LOCKED.into()));
                    state
                }
                State::Idle if !locked => {
                    let _ = request.reply.send(Ok(Grant {
                        ticket: idle_ticket,
                        claimed: false,
                        handback: None,
                    }));
                    State::Idle
                }
                State::Idle => {
                    let quiet = blocked.is_empty() && acting.is_empty();
                    #[cfg(not(test))]
                    let relock = lock_screen;
                    #[cfg(test)]
                    let relock = || {};
                    let started = (quiet && path.exists() && enabled(&request.worker))
                        .then(|| start(&path, IDLE_SECONDS, relock).ok())
                        .flatten();
                    match started {
                        Some((guardian, lines)) => State::Starting {
                            pending: vec![request],
                            covered: false,
                            guardian,
                            lines,
                            until: Instant::now() + UNLOCK,
                        },
                        None => {
                            let _ = request.reply.send(Err(SCREEN_LOCKED.into()));
                            State::Idle
                        }
                    }
                }
                mut state => {
                    match &mut state {
                        State::Starting { pending, .. } => pending.push(request),
                        State::Owned { workers, .. }
                            if !locked || lock_state.is_some_and(|read| read() == Some(false)) =>
                        {
                            request.join(workers, &mut ids, &own, &enabled);
                        }
                        State::Owned { .. } => state = release(state),
                        State::Releasing { workers, .. } if !workers.contains(&request.worker) => {
                            let _ = request.reply.send(Err(DESKTOP_BUSY.into()));
                        }
                        State::Suppressed {
                            since: Some(since), ..
                        } => {
                            let quiet = idle.map_or(RESUME, |read| {
                                Duration::from_secs_f64(read().clamp(0.0, RESUME.as_secs_f64()))
                            });
                            let wait = RESUME.saturating_sub(since.elapsed()).max(RESUME - quiet);
                            let _ = request.reply.send(Err(Refusal::paused(wait)));
                        }
                        _ => {}
                    }
                    state
                }
            },
            Message::Receipt {
                worker,
                ticket,
                claimed,
            } => {
                if let State::Owned { workers, .. } = &mut state {
                    if let Some(member) = workers.get_mut(&worker).filter(|m| m.ticket == ticket) {
                        if claimed {
                            member.outstanding = None;
                        } else if let Some(count) = &mut member.outstanding {
                            *count -= 1;
                            if *count == 0 {
                                state = depart(state, &worker, false);
                            }
                        }
                    }
                }
                state
            }
            Message::Act {
                worker,
                ticket,
                call,
                reply,
            } => {
                let valid = |current| ticket == Some(current) || (cfg!(test) && ticket.is_none());
                let allowed = !Call::stopped(&call)
                    && !reply.is_closed()
                    && enabled(&worker)
                    && match &mut state {
                        State::Idle => valid(idle_ticket),
                        State::Owned {
                            workers, guardian, ..
                        } if acting.is_empty()
                            && blocked.is_empty()
                            && workers.get(&worker).is_some_and(|m| valid(m.ticket)) =>
                        {
                            if guardian.keep_alive().is_err() {
                                state = release(state);
                                false
                            } else {
                                true
                            }
                        }
                        _ => false,
                    };
                let admission = allowed.then(|| own.upgrade()).flatten().map(|messages| {
                    ids += 1;
                    acting.entry(worker.clone()).or_default().insert(ids);
                    Acting {
                        messages,
                        worker,
                        id: ids,
                        settled: true,
                    }
                });
                let _ = reply.send(admission);
                state
            }
            Message::Done {
                worker,
                id,
                settled,
            } => {
                let live = acting
                    .get_mut(&worker)
                    .is_some_and(|calls| calls.remove(&id));
                if acting.get(&worker).is_some_and(BTreeSet::is_empty) {
                    acting.remove(&worker);
                }
                if live && !settled {
                    state = release(state);
                    blocked.insert(worker);
                }
                state
            }
            Message::Hold { worker } => {
                let state = release(state);
                blocked.insert(worker);
                state
            }
            Message::Release {
                worker,
                retired,
                stop,
                reply,
            } => {
                if retired {
                    blocked.remove(&worker);
                    acting.remove(&worker);
                }
                let state = depart(state, &worker, stop);
                match &state {
                    State::Releasing { workers, .. } if workers.contains(&worker) => {
                        waiting.push(reply)
                    }
                    _ => {
                        let _ = reply.send(());
                    }
                }
                state
            }
        };
    }
}

#[cfg(not(test))]
fn lock_screen() {
    let lock = unsafe {
        let login = libc::dlopen(
            c"/System/Library/PrivateFrameworks/login.framework/Versions/Current/login".as_ptr(),
            libc::RTLD_LAZY,
        );
        if login.is_null() {
            return;
        }
        libc::dlsym(login, c"SACLockScreenImmediate".as_ptr())
    };
    if !lock.is_null() {
        let lock: extern "C" fn() = unsafe { std::mem::transmute(lock) };
        lock();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};

    static RELOCKS: AtomicUsize = AtomicUsize::new(0);
    static SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn count() {
        RELOCKS.fetch_add(1, Ordering::SeqCst);
    }

    fn run(script: &str) -> (usize, String) {
        let _serial = SERIAL.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let guardian = dir.path().join("guardian");
        std::fs::write(&guardian, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(
            &guardian,
            std::os::unix::fs::PermissionsExt::from_mode(0o755),
        )
        .unwrap();
        let before = RELOCKS.load(Ordering::SeqCst);
        let (_use, watch) = start(&guardian, 60, count).unwrap();
        let (mut watch, mut last) = (watch, String::new());
        while let Some(event) = watch.blocking_recv() {
            if let GuardianEvent::Line(line) = event {
                last = line;
            }
        }
        (RELOCKS.load(Ordering::SeqCst) - before, last)
    }

    #[test]
    fn relocks_when_the_guardian_is_killed_after_covering() {
        assert_eq!(
            run("echo 'covered 1'; echo unlocked; kill -9 $$"),
            (1, "unlocked".into())
        );
    }

    #[test]
    fn relocks_when_the_guardian_is_killed_before_covering() {
        assert_eq!(run("kill -9 $$"), (1, String::new()));
    }

    #[test]
    fn relocks_when_the_guardian_fails_to_relock() {
        assert_eq!(
            run("echo 'covered 1'; echo 'ended idle relock_failed'; exit 3"),
            (1, "ended idle relock_failed".into())
        );
    }

    #[test]
    fn leaves_the_screen_alone_after_a_clean_end() {
        assert_eq!(
            run("echo 'covered 1'; echo 'ended stopped'"),
            (0, "ended stopped".into())
        );
    }

    #[test]
    fn leaves_the_screen_alone_when_a_start_gate_refuses() {
        assert_eq!(
            run("echo 'ended not_locked'; exit 2"),
            (0, "ended not_locked".into())
        );
    }

    #[tokio::test]
    async fn a_locked_launch_and_a_crash_both_refuse_workers_until_manual_unlock() {
        static LOCKED: AtomicBool = AtomicBool::new(true);
        let dir = tempfile::tempdir().unwrap();
        let guardian = dir.path().join("guardian");
        std::fs::write(
            &guardian,
            "#!/bin/sh\necho 'covered 1'\necho unlocked\nwhile read line; do :; done\nkill -9 $$\n",
        )
        .unwrap();
        std::fs::set_permissions(
            &guardian,
            std::os::unix::fs::PermissionsExt::from_mode(0o755),
        )
        .unwrap();
        let (gate, task) = Gatekeeper::new(
            guardian,
            |_| true,
            Some((|| Some(LOCKED.load(Ordering::SeqCst)), || 0.0)),
            false,
        );
        tokio::spawn(task);
        assert!(gate.gate("first", true, None).await.is_err());
        LOCKED.store(false, Ordering::SeqCst);
        assert!(gate.gate("first", false, None).await.is_ok());

        LOCKED.store(true, Ordering::SeqCst);
        assert!(gate.gate("first", true, None).await.is_ok());
        LOCKED.store(false, Ordering::SeqCst);
        assert!(gate.retired("first").await);
        assert!(gate.gate("second", false, None).await.is_err());
        LOCKED.store(true, Ordering::SeqCst);
        assert!(gate.gate("second", true, None).await.is_err());
        LOCKED.store(false, Ordering::SeqCst);
        assert!(gate.gate("second", false, None).await.is_ok());
    }

    fn guardian_script(dir: &Path, script: &str) -> PathBuf {
        let guardian = dir.join("guardian");
        std::fs::write(&guardian, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(
            &guardian,
            std::os::unix::fs::PermissionsExt::from_mode(0o755),
        )
        .unwrap();
        guardian
    }

    #[tokio::test]
    async fn owner_input_suppression_resumes_after_a_quiet_minute_since_it_began() {
        static LOCKED: AtomicBool = AtomicBool::new(false);
        static IDLE: AtomicU64 = AtomicU64::new(0);
        let dir = tempfile::tempdir().unwrap();
        let interrupted = dir.path().join("interrupted");
        let guardian = guardian_script(
            dir.path(),
            &format!(
                "echo 'covered 1'\nif [ -e '{0}' ]; then echo unlocked; while read line; do :; done; echo 'ended stopped'; else touch '{0}'; echo owner_input; echo 'ended local_input'; fi",
                interrupted.display()
            ),
        );
        let (gate, task) = Gatekeeper::new(
            guardian,
            |_| true,
            Some((
                || Some(LOCKED.load(Ordering::SeqCst)),
                || IDLE.load(Ordering::SeqCst) as f64,
            )),
            false,
        );
        let started = Instant::now();
        tokio::spawn(task);
        assert!(gate.gate("first", false, None).await.is_ok());
        LOCKED.store(true, Ordering::SeqCst);
        assert!(gate.gate("first", true, None).await.is_err());
        assert!(gate.retired("first").await);
        tokio::time::pause();
        let elapsed = started.elapsed();

        IDLE.store(10_000, Ordering::SeqCst);
        assert!(gate.gate("second", true, None).await.is_err());
        tokio::time::advance(RESUME - elapsed - Duration::from_secs(1)).await;
        assert!(gate.gate("second", true, None).await.is_err());

        tokio::time::advance(Duration::from_secs(2)).await;
        IDLE.store(5, Ordering::SeqCst);
        assert!(gate.gate("second", true, None).await.is_err());
        IDLE.store(59, Ordering::SeqCst);
        assert!(gate.gate("second", true, None).await.is_err());

        IDLE.store(60, Ordering::SeqCst);
        tokio::time::resume();
        assert!(gate.gate("second", true, None).await.is_ok());
        assert!(gate.retired("second").await);
    }

    #[tokio::test]
    async fn a_locked_launch_pauses_only_while_the_owner_was_just_there() {
        static IDLE: AtomicU64 = AtomicU64::new(59);
        let dir = tempfile::tempdir().unwrap();
        let guardian = guardian_script(
            dir.path(),
            "echo 'covered 1'\necho unlocked\nwhile read line; do :; done\necho 'ended stopped'",
        );
        let (gate, task) = Gatekeeper::new(
            guardian,
            |_| true,
            Some((|| Some(true), || IDLE.load(Ordering::SeqCst) as f64)),
            false,
        );
        tokio::time::pause();
        tokio::spawn(task);
        assert_eq!(
            gate.gate("first", true, None).await,
            Err(Refusal {
                reason: LOCKED_USE_PAUSED,
                message: Some("Locked Use is paused for 1 more minute after HyperNeo Desktop restarted or the owner used the Mac. Call again then; no one needs to unlock the Mac.".into()),
            })
        );
        tokio::time::advance(RESUME + Duration::from_secs(1)).await;
        IDLE.store(60, Ordering::SeqCst);
        tokio::time::resume();
        assert!(gate.gate("first", true, None).await.is_ok());
        assert!(gate.retired("first").await);
    }

    #[test]
    fn a_clean_launch_on_a_quiet_locked_mac_starts_ready() {
        let now = Instant::now();
        assert!(matches!(startup_state(Some(true), false, true, now), State::Idle));
        assert!(matches!(startup_state(Some(true), false, false, now), State::Suppressed { .. }));
        assert!(matches!(startup_state(Some(true), true, true, now), State::Suppressed { .. }));
        assert!(matches!(startup_state(None, false, true, now), State::Suppressed { .. }));
    }

    #[tokio::test]
    async fn shutdown_confirms_guardian_exit_even_before_a_driver_exists() {
        for (status, confirmed) in [(0, true), (1, false)] {
            let dir = tempfile::tempdir().unwrap();
            let guardian = guardian_script(
                dir.path(),
                &format!("echo 'covered 1'\necho unlocked\nwhile read line; do :; done\necho 'ended stopped'\nexit {status}"),
            );
            let (gate, task) = Gatekeeper::new(guardian, |_| true, None, false);
            tokio::spawn(task);
            assert!(gate.gate("worker", true, None).await.is_ok());
            assert_eq!(gate.shutdown().await, confirmed);
            assert_eq!(
                gate.gate("worker", true, None).await,
                Err(SCREEN_LOCKED.into())
            );
        }
    }

    #[tokio::test]
    async fn restarting_after_a_desktop_crash_requires_a_manual_unlock() {
        static LOCKED: AtomicBool = AtomicBool::new(true);
        let dir = tempfile::tempdir().unwrap();
        let guardian = guardian_script(
            dir.path(),
            "echo 'covered 1'\necho unlocked\nwhile read line; do :; done\necho 'ended stopped'",
        );
        let (gate, task) = Gatekeeper::new(
            guardian,
            |_| true,
            Some((|| Some(LOCKED.load(Ordering::SeqCst)), || 10_000.0)),
            true,
        );
        tokio::time::pause();
        tokio::spawn(task);
        assert_eq!(
            gate.gate("first", true, None).await,
            Err(SCREEN_LOCKED.into())
        );
        tokio::time::advance(RESUME + Duration::from_secs(1)).await;
        tokio::time::resume();
        assert_eq!(
            gate.gate("first", true, None).await,
            Err(SCREEN_LOCKED.into())
        );
        LOCKED.store(false, Ordering::SeqCst);
        assert!(gate.gate("first", false, None).await.is_ok());
        LOCKED.store(true, Ordering::SeqCst);
        assert!(gate.gate("first", true, None).await.is_ok());
        assert!(gate.retired("first").await);
    }

    #[tokio::test]
    async fn startup_waiters_share_one_guardian_and_leave_independently() {
        let dir = tempfile::tempdir().unwrap();
        let guardian = guardian_script(
            dir.path(),
            "echo 'covered 1'; sleep 0.1; echo unlocked; while read line; do :; done; echo 'ended stopped'",
        );
        let (gate, task) = Gatekeeper::new(guardian, |_| true, None, false);
        tokio::spawn(task);
        let (first, second) = tokio::join!(
            gate.gate("first", true, None),
            gate.gate("second", true, None)
        );
        let first = Some(first.unwrap());
        let second = Some(second.unwrap());
        let mut action = gate.act("first", first, None).await.unwrap();
        assert!(gate.act("second", second, None).await.is_none());
        action.settled = true;
        drop(action);
        assert!(gate.leave("first").await);
        assert!(gate.act("first", first, None).await.is_none());
        let mut action = gate.act("second", second, None).await.unwrap();
        action.settled = true;
        drop(action);
        assert!(gate.leave("second").await);
        assert!(gate.act("second", second, None).await.is_none());
    }

    #[tokio::test]
    async fn stop_invalidates_every_participant_even_after_rejoining() {
        let dir = tempfile::tempdir().unwrap();
        let guardian = guardian_script(
            dir.path(),
            "echo 'covered 1'; echo unlocked; while read line; do :; done; echo 'ended stopped'",
        );
        let (gate, task) = Gatekeeper::new(guardian, |worker| worker != "disabled", None, false);
        tokio::spawn(task);
        gate.gate("first", true, None).await.unwrap();
        assert!(gate.gate("disabled", false, None).await.is_err());
        let old = gate.gate("second", false, None).await.unwrap();
        assert!(gate.cancel_turn("first").await);
        let next = gate.gate("second", true, None).await.unwrap();
        assert!(gate.act("second", Some(old), None).await.is_none());
        drop(gate.act("second", Some(next), None).await.unwrap());
        assert!(gate.act("second", Some(next), None).await.is_none());
        assert!(gate.retired("second").await);
    }

    #[tokio::test]
    async fn a_guardian_crash_stays_suppressed_after_a_quiet_minute() {
        static LOCKED: AtomicBool = AtomicBool::new(false);
        let dir = tempfile::tempdir().unwrap();
        let guardian = guardian_script(dir.path(), "echo 'covered 1'\nkill -9 $$");
        let (crashed, task) = Gatekeeper::new(
            guardian,
            |_| true,
            Some((|| Some(LOCKED.load(Ordering::SeqCst)), || 10_000.0)),
            false,
        );
        tokio::spawn(task);
        assert!(crashed.gate("first", true, None).await.is_err());
        LOCKED.store(true, Ordering::SeqCst);
        assert!(crashed.gate("first", true, None).await.is_err());

        tokio::time::pause();
        tokio::time::advance(RESUME + Duration::from_secs(1)).await;
        assert!(crashed.gate("first", true, None).await.is_err());
    }

    #[test]
    fn keep_alive_reaches_the_guardian_and_dropping_ends_it() {
        let _serial = SERIAL.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let guardian = dir.path().join("guardian");
        std::fs::write(
            &guardian,
            "#!/bin/sh\necho 'covered 1'\nread line\necho \"got $line\"\nread line || echo 'ended owner_gone'\n",
        )
        .unwrap();
        std::fs::set_permissions(
            &guardian,
            std::os::unix::fs::PermissionsExt::from_mode(0o755),
        )
        .unwrap();
        let (mut use_, mut watch) = start(&guardian, 60, count).unwrap();
        use_.keep_alive().unwrap();
        assert!(
            matches!(watch.blocking_recv(), Some(GuardianEvent::Line(line)) if line == "covered 1")
        );
        assert!(
            matches!(watch.blocking_recv(), Some(GuardianEvent::Line(line)) if line == "got alive")
        );
        drop(use_);
        assert!(
            matches!(watch.blocking_recv(), Some(GuardianEvent::Line(line)) if line == "ended owner_gone")
        );
        assert!(matches!(
            watch.blocking_recv(),
            Some(GuardianEvent::Exited { crashed: false })
        ));
        assert!(watch.blocking_recv().is_none());
    }
}
