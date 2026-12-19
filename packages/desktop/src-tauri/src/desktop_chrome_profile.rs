use serde_json::{json, Value};
use std::{
    ffi::CStr,
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

pub(crate) const BUNDLE: &str = "com.google.Chrome";
const DIRECTORY: &str = "Library/Application Support/Google/Chrome";

// Match the driver's NSWorkspace launch environment, which takes HOME from
// the account record even when the driver runs with a disposable HOME.
fn account_home() -> Option<PathBuf> {
    let mut buffer = vec![0; 16384];
    let mut record = std::mem::MaybeUninit::uninit();
    let mut entry = std::ptr::null_mut();
    unsafe {
        if libc::getpwuid_r(
            libc::geteuid(),
            record.as_mut_ptr(),
            buffer.as_mut_ptr(),
            buffer.len(),
            &mut entry,
        ) != 0
            || entry.is_null()
            || (*entry).pw_dir.is_null()
        {
            return None;
        }
        let home = PathBuf::from(CStr::from_ptr((*entry).pw_dir).to_str().ok()?);
        home.is_absolute().then_some(home)
    }
}

fn hostname() -> Option<String> {
    let mut name = [0u8; 256];
    if unsafe { libc::gethostname(name.as_mut_ptr().cast(), name.len()) } != 0 {
        return None;
    }
    let name = CStr::from_bytes_until_nul(&name).ok()?.to_str().ok()?;
    (!name.is_empty()).then(|| name.to_owned())
}

// Chrome owns initialization. Never create, repair or remove profile files.
fn directory(home: &Path) -> Option<PathBuf> {
    let mut path = home.to_owned();
    for part in Path::new(DIRECTORY) {
        path.push(part);
        match path.symlink_metadata() {
            Ok(info) if info.is_dir() && info.uid() == unsafe { libc::geteuid() } => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            _ => return None,
        }
    }
    Some(home.join(DIRECTORY))
}

// SingletonLock is a symlink to hostname-pid, not a file to open. A foreign,
// malformed or unreadable lock is not evidence that the profile is free.
pub(super) fn owner(data: &Path, host: &str) -> Result<Option<i32>, ()> {
    let link = match fs::read_link(data.join("SingletonLock")) {
        Ok(link) => link,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    let (name, pid) = link.to_str().and_then(|s| s.rsplit_once('-')).ok_or(())?;
    let pid = pid.parse::<i32>().map_err(|_| ())?;
    (host == name && pid > 1).then_some(Some(pid)).ok_or(())
}

pub(crate) fn owns(pid: i32) -> bool {
    account_home()
        .and_then(|home| directory(&home))
        .and_then(|data| owner(&data, &hostname()?).ok().flatten())
        == Some(pid)
}

pub(super) fn launch(home: &Path) -> Option<Value> {
    let data = directory(home)?;
    owner(&data, &hostname()?).ok()?.is_none().then(|| {
        json!({
            "bundle_id": BUNDLE,
            "additional_arguments": [
                format!("--user-data-dir={}", data.display()),
                // Workers read windows that other apps cover; without this
                // Chrome stops painting them and drops the page's AX tree.
                "--disable-backgrounding-occluded-windows"
            ]
        })
    })
}

pub(crate) enum Launch {
    Start(Value),
    Running(i32, Value),
}

pub(crate) fn plan(requirement: &Value) -> Result<Launch, &'static str> {
    match super::chrome_pids()[..] {
        [] => account_home()
            .and_then(|home| launch(&home))
            .map(Launch::Start)
            .ok_or("target_unverified"),
        [pid] => verified(&json!(pid), requirement)
            .map(|instance| Launch::Running(pid, instance))
            .ok_or("target_mismatch"),
        _ => Err("target_mismatch"),
    }
}

pub(crate) fn verified(pid: &Value, requirement: &Value) -> Option<Value> {
    let target = super::super::target::resolve("open_tab", &json!({"pid": pid}), None);
    let app = &target["value"];
    (app["bundle_id"] == BUNDLE && app["requirement"] == *requirement)
        .then(|| app["instance"].clone())
}
