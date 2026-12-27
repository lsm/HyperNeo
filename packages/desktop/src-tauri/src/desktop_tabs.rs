use objc2_app_kit::{NSApplicationActivationPolicy, NSRunningApplication};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
const FILE: &str = "opened.json";
const CHROME_EXECUTABLE: &str = "/Google Chrome.app/Contents/MacOS/Google Chrome";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Opened {
    pub(super) todo: String,
    pub(super) pid: i32,
    pub(super) token: String,
    pub(super) tab: Value,
    #[serde(default, rename = "createdAt")]
    pub(super) created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) instance: Option<Value>,
}

#[derive(Debug, PartialEq)]
pub(super) enum Event {
    Done(String),
    Denied,
    Failed,
    OpenFailed {
        code: &'static str,
        stage: &'static str,
        os_status: Option<isize>,
        elapsed_ms: u64,
    },
}

/// Todos whose dispatch reached the host, numbered so a sweep forgets only what it saw.
#[derive(Default)]
pub(super) struct Dispatched {
    next: u64,
    todos: BTreeMap<String, u64>,
}
impl Dispatched {
    pub(super) fn note(&mut self, todo: &str) {
        self.next += 1;
        self.todos.insert(todo.to_owned(), self.next);
    }
    pub(super) fn mark(&self) -> u64 {
        self.next
    }
    pub(super) fn forget(&mut self, mark: u64) {
        self.todos.retain(|_, seen| *seen > mark);
    }
    pub(super) fn active(&self, todo: &str, live: &[String]) -> bool {
        live.iter().any(|id| id == todo) || self.todos.contains_key(todo)
    }
}

pub(super) fn inventory() -> Value {
    let windows = platform_macos::windows::all_windows();
    let mut browsers = serde_json::Map::new();
    for (name, bundle) in [
        ("chrome", "com.google.Chrome"),
        ("safari", "com.apple.Safari"),
        ("firefox", "org.mozilla.firefox"),
    ] {
        let apps = NSRunningApplication::runningApplicationsWithBundleIdentifier(
            &objc2_foundation::NSString::from_str(bundle),
        );
        let seen = windows
            .iter()
            .filter(|w| apps.iter().any(|app| app.processIdentifier() == w.pid))
            .count();
        browsers.insert(
            name.into(),
            serde_json::json!({"running": apps.len(), "seen": seen, "skipped": seen}),
        );
    }
    serde_json::json!({"seen": windows.len(), "browsers": browsers, "closed": 0})
}

pub(super) fn window(record: &Opened) -> Option<super::leases::Target> {
    lookup(record).ok().flatten()
}

pub(super) fn lookup(record: &Opened) -> std::result::Result<Option<super::leases::Target>, ()> {
    if record.todo.is_empty()
        || !record.token.starts_with("hn-")
        || record.token.len() <= 3
        || !(record.tab.is_number() || record.tab.as_str().is_some_and(|id| !id.is_empty()))
    {
        return Err(());
    }
    let live = || {
        platform_macos::windows::all_windows()
            .into_iter()
            .filter(|w| w.pid == record.pid && w.title.contains(&record.token))
            .map(|w| w.window_id)
            .collect::<Vec<_>>()
    };
    #[cfg(not(test))]
    let ids = live();
    #[cfg(test)]
    let ids = if super::delivery::live_proof() {
        live()
    } else {
        let path = std::env::var_os("FIXTURE_CHROME_WINDOWS").ok_or(())?;
        let listing: BTreeMap<String, Vec<u32>> =
            serde_json::from_slice(&fs::read(path).map_err(|_| ())?).map_err(|_| ())?;
        listing.get(&record.token).cloned().unwrap_or_default()
    };
    if ids.is_empty() && chrome::missing(record) {
        return Ok(None);
    }
    let [id] = ids.as_slice() else { return Err(()) };
    let resolved = super::target::recorded_window(record, Some(*id));
    #[cfg(not(test))]
    if resolved["value"]["bundle_id"] != "com.google.Chrome" {
        return Err(());
    }
    super::leases::Target::of(&resolved["value"])
        .map(Some)
        .ok_or(())
}

pub(super) fn opened(todo: &str, pid: i32, token: &str, event: &Event) -> Option<Opened> {
    let Event::Done(reply) = event else {
        return None;
    };
    (!reply.is_empty()).then(|| Opened {
        todo: todo.to_owned(),
        pid,
        token: token.to_owned(),
        tab: Value::String(reply.clone()),
        created_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
        instance: None,
    })
}

pub(super) fn token() -> String {
    let mut bytes = [0u8; 16];
    unsafe { libc::arc4random_buf(bytes.as_mut_ptr().cast(), bytes.len()) };
    format!(
        "hn-{}",
        bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()
    )
}

#[path = "desktop_chrome.rs"]
mod chrome;

/// A web address a new window may open: no scripts, files or browser pages.
pub(super) fn web_address(url: &str) -> bool {
    let rest = url
        .split_once("://")
        .filter(|(scheme, _)| ["http", "https"].iter().any(|s| scheme.eq_ignore_ascii_case(s)));
    rest.is_some_and(|(_, rest)| !rest.is_empty())
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
}

pub(super) fn open(pid: i32, name: &str, url: Option<&str>) -> Event {
    chrome::send(pid, name, None, url)
}

pub(super) enum Seen {
    Present,
    Absent,
    Unknown,
}

pub(super) fn present(record: &Opened) -> Seen {
    match chrome::present(record) {
        Ok(true) => Seen::Present,
        Ok(false) => Seen::Absent,
        Err(_) => Seen::Unknown,
    }
}

pub(super) fn close(record: &Opened) -> Event {
    chrome::send(record.pid, &record.token, Some(record.tab.clone()), None)
}

pub(super) fn process_exists(pid: i32) -> bool {
    let signalled = unsafe { libc::kill(pid, 0) } == 0;
    signalled || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

#[path = "desktop_chrome_profile.rs"]
pub(super) mod profile;

fn chrome_candidate(
    path: &[u8],
    policy: impl FnOnce() -> Option<NSApplicationActivationPolicy>,
) -> bool {
    // A running browser can move to a code-signing clone during an update.
    // Headless Chrome uses the same executable but cannot activate a window.
    (path.ends_with(CHROME_EXECUTABLE.as_bytes())
        || path.ends_with(b"/Google Chrome.app.bundle/Contents/MacOS/Google Chrome"))
        && policy() == Some(NSApplicationActivationPolicy::Regular)
}

/// Interactive Chrome using this account's normal data directory, even on another Space.
pub(super) fn chrome_pids() -> Vec<i32> {
    #[cfg(test)]
    if let Ok(pid) = std::env::var("FIXTURE_CHROME_PID") {
        return vec![pid.parse().unwrap()];
    }
    let mut pids = vec![0i32; 8192];
    let size = (pids.len() * std::mem::size_of::<i32>()) as i32;
    let count = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) };
    pids.truncate(count.max(0) as usize);
    pids.into_iter()
        .filter(|pid| {
            let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
            let size = std::mem::size_of_val(&info) as i32;
            let read = unsafe {
                libc::proc_pidinfo(
                    *pid,
                    libc::PROC_PIDTBSDINFO,
                    0,
                    (&mut info as *mut libc::proc_bsdinfo).cast(),
                    size,
                )
            };
            if read != size || info.pbi_uid != unsafe { libc::geteuid() } {
                return false;
            }
            let mut path = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
            let length =
                unsafe { libc::proc_pidpath(*pid, path.as_mut_ptr().cast(), path.len() as u32) };
            length > 0
                && chrome_candidate(&path[..length as usize], || {
                    NSRunningApplication::runningApplicationWithProcessIdentifier(*pid)
                        .map(|app| app.activationPolicy())
                })
                && profile::owns(*pid)
        })
        .collect()
}

pub(super) fn read(directory: &Path) -> Result<Vec<Opened>> {
    match fs::read(directory.join(FILE)) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.into()),
    }
}

pub(super) fn write(directory: &Path, records: &[Opened]) -> Result<()> {
    if records.is_empty() {
        return match fs::remove_file(directory.join(FILE)) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error.into()),
            _ => Ok(()),
        };
    }
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    file.write_all(&serde_json::to_vec(records)?)?;
    file.as_file().sync_all()?;
    file.persist(directory.join(FILE))?;
    fs::File::open(directory)?.sync_all()?;
    Ok(())
}

pub(super) fn append(directory: &Path, record: Opened) -> Result<()> {
    let mut records = read(directory)?;
    records.push(record);
    write(directory, &records)
}

/// Worker record directories that hold opened tabs.
pub(super) fn holders(base: &Path) -> Vec<(String, PathBuf)> {
    let Ok(entries) = fs::read_dir(base.join("workers")) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|entry| entry.path().join(FILE).is_file())
        .filter_map(|entry| Some((entry.file_name().into_string().ok()?, entry.path())))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn record(todo: &str) -> Opened {
        Opened {
            todo: todo.into(),
            pid: 4242,
            token: "hn-00ff".into(),
            tab: json!("1234"),
            created_at: 0,
            instance: None,
        }
    }

    #[test]
    fn chrome_launch_uses_the_account_data_root_without_forcing_a_new_instance() {
        let account = tempfile::tempdir().unwrap();
        let data = account
            .path()
            .join("Library/Application Support/Google/Chrome");
        fs::create_dir_all(data.join("Default")).unwrap();
        let launch = profile::launch(account.path()).unwrap();
        assert_eq!(
            launch,
            json!({
                "bundle_id": "com.google.Chrome",
                "additional_arguments": [format!("--user-data-dir={}", data.display())]
            })
        );
        assert!(!account
            .path()
            .join("Library/Application Support/HyperNeo")
            .exists());
    }

    #[test]
    fn chrome_launch_never_starts_over_an_existing_profile_lock() {
        use std::os::unix::fs::symlink;
        let account = tempfile::tempdir().unwrap();
        let data = account
            .path()
            .join("Library/Application Support/Google/Chrome");
        fs::create_dir_all(&data).unwrap();
        let lock = data.join("SingletonLock");
        symlink("host-name-4242", &lock).unwrap();
        assert_eq!(profile::owner(&data, "host-name"), Ok(Some(4242)));
        assert!(profile::launch(account.path()).is_none());
        assert!(profile::owner(&data, "different-host").is_err());
        fs::remove_file(&lock).unwrap();
        symlink("host-name-invalid", &lock).unwrap();
        assert!(profile::launch(account.path()).is_none());
        fs::remove_file(&lock).unwrap();
        fs::write(&lock, b"").unwrap();
        assert!(profile::launch(account.path()).is_none());
    }

    #[test]
    fn chrome_launch_refuses_a_redirected_data_directory() {
        let account = tempfile::tempdir().unwrap();
        let root = account.path().join("Library/Application Support");
        fs::create_dir_all(root.join("Other/Chrome")).unwrap();
        std::os::unix::fs::symlink(root.join("Other"), root.join("Google")).unwrap();
        assert!(profile::launch(account.path()).is_none());
    }

    #[test]
    fn open_tab_counts_only_interactive_chrome_processes() {
        use NSApplicationActivationPolicy as Policy;
        let installed = b"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
        let clone = b"/clone/Google Chrome.app.bundle/Contents/MacOS/Google Chrome";
        assert!(chrome_candidate(installed, || Some(Policy::Regular)));
        assert!(!chrome_candidate(installed, || Some(Policy::Prohibited)));
        assert!(chrome_candidate(clone, || Some(Policy::Regular)));
        assert!(!chrome_candidate(clone, || Some(Policy::Prohibited)));
        assert!(!chrome_candidate(installed, || Some(Policy::Accessory)));
        assert!(!chrome_candidate(installed, || None));
        assert!(!chrome_candidate(
            b"/Other.app/Contents/MacOS/Google Chrome",
            || Some(Policy::Regular)
        ));
    }

    #[test]
    fn a_new_window_opens_only_web_addresses() {
        for url in ["https://example.com/a?b=c", "HTTP://localhost:80/"] {
            assert!(web_address(url), "{url}");
        }
        for url in [
            "",
            "https://",
            "example.com",
            "javascript://example.com/%0aalert(1)",
            "file:///etc/hosts",
            "chrome://settings",
            "https://example.com/a b",
        ] {
            assert!(!web_address(url), "{url}");
        }
    }

    #[test]
    fn open_tab_records_exactly_the_tab_chrome_returned() {
        let made = opened("todo-a", 4242, "hn-00ff", &Event::Done("1234".into()));
        let mut made = made.unwrap();
        assert!(made.created_at > 0);
        made.created_at = 0;
        assert_eq!(made, record("todo-a"));
        let text = opened("todo-a", 4242, "hn-00ff", &Event::Done("77".into())).unwrap();
        assert_eq!(text.tab, json!("77"));
        assert_eq!(opened("todo-a", 4242, "hn-00ff", &Event::Denied), None);
        assert_eq!(opened("todo-a", 4242, "hn-00ff", &Event::Failed), None);
        assert_eq!(
            opened("todo-a", 4242, "hn-00ff", &Event::Done(String::new())),
            None
        );
    }

    #[test]
    fn a_sweep_skips_live_todos_and_todos_that_dispatched_since_the_last_sweep() {
        let mut dispatched = Dispatched::default();
        let live = vec!["todo-live".to_owned()];
        assert!(dispatched.active("todo-live", &live));
        assert!(!dispatched.active("todo-done", &live));
        dispatched.note("todo-done");
        let mark = dispatched.mark();
        assert!(dispatched.active("todo-done", &live));
        dispatched.note("todo-later");
        dispatched.forget(mark);
        assert!(!dispatched.active("todo-done", &live));
        assert!(dispatched.active("todo-later", &live));
    }

    #[test]
    fn records_round_trip_and_an_empty_list_removes_the_file() {
        let directory = tempfile::tempdir().unwrap();
        assert_eq!(read(directory.path()).unwrap(), Vec::new());
        append(directory.path(), record("todo-a")).unwrap();
        append(directory.path(), record("todo-b")).unwrap();
        assert_eq!(
            read(directory.path()).unwrap(),
            vec![record("todo-a"), record("todo-b")]
        );
        write(directory.path(), &[]).unwrap();
        assert!(!directory.path().join(FILE).exists());
    }

    #[test]
    fn tokens_are_random_window_names() {
        let (one, two) = (token(), token());
        assert!(one.starts_with("hn-") && one.len() == 35);
        assert_ne!(one, two);
    }
}
