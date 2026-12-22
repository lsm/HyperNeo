use super::commitment;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    process::Child,
    sync::Mutex,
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

    pub(super) fn sites(&self, app: &Value) -> Option<Vec<String>> {
        let id = app.as_str()?;
        let (_, sites) = self.task_grant.as_ref()?.iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(id))?;
        let paid_site = self.payment_facts.as_ref()
            .filter(|_| self.card_kind == Some(commitment::Card::Payment))
            .and_then(|facts| commitment::https_origin(facts["address"].as_str()?));
        Some(sites.iter().cloned().chain(paid_site).collect())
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
