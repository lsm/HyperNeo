#[cfg(target_os = "macos")]
mod termination;
mod desktop_join;
mod desktop_permissions;
#[cfg(all(target_os = "macos", not(debug_assertions)))]
mod permissions_page;
#[cfg_attr(not(target_os = "macos"), path = "desktop_worker.rs")]
mod desktop_drivers;
#[cfg(target_os = "macos")]
mod locked_use_install;
mod session_links;
mod approval;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{
	menu::{Menu, MenuItem},
	tray::TrayIconBuilder,
	Emitter, Manager, Runtime,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};
#[cfg(not(target_os = "macos"))]
use tauri_plugin_shell::process::CommandChild;
#[cfg(target_os = "macos")]
type CommandChild = std::process::Child;

// Store the sidecar child process for cleanup.
struct SidecarState {
	child: std::sync::Arc<Mutex<Option<CommandChild>>>,
}

// Serializes startup resolution so the readiness poll and the sidecar's
// termination handler never both claim (and never both report) the outcome.
#[derive(Default)]
struct StartupState {
	finished: AtomicBool,
	last_daemon_error: Mutex<Option<String>>,
}

fn remember_daemon_error<R: Runtime>(app: &tauri::AppHandle<R>, line: &str) {
	let trimmed = line.trim();
	if trimmed.is_empty() {
		return;
	}
	// The daemon's stderr also carries non-fatal noise (e.g. an SDK prefetch
	// warning). Keep the first line that names a real startup failure.
	let is_fatal = trimmed.contains("Fatal")
		|| trimmed.contains("already running with this database")
		|| trimmed.contains("Failed to initialize daemon");
	if !is_fatal {
		return;
	}
	if let Some(state) = app.try_state::<StartupState>() {
		if let Ok(mut guard) = state.last_daemon_error.lock() {
			if guard.is_none() {
				*guard = Some(trimmed.to_string());
			}
		}
	}
}

fn last_daemon_error<R: Runtime>(app: &tauri::AppHandle<R>) -> Option<String> {
	app.try_state::<StartupState>()
		.and_then(|state| state.last_daemon_error.lock().ok().and_then(|guard| guard.clone()))
}

#[cfg(target_os = "macos")]
fn spawn_sidecar(
	command: tauri_plugin_shell::process::Command,
) -> std::io::Result<(
	tokio::sync::mpsc::Receiver<tauri_plugin_shell::process::CommandEvent>,
	CommandChild,
)> {
	use std::io::{BufRead, BufReader};
	use std::process::Stdio;
	use tauri_plugin_shell::process::{CommandEvent, TerminatedPayload};
	let mut command: std::process::Command = command.into();
	let mut child = command
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped())
		.spawn()?;
	let (tx, rx) = tokio::sync::mpsc::channel(1);
	fn pipe<R: std::io::Read + Send + 'static>(
		reader: R,
		tx: tokio::sync::mpsc::Sender<CommandEvent>,
		event: fn(Vec<u8>) -> CommandEvent,
	) -> std::thread::JoinHandle<()> {
		std::thread::spawn(move || {
			for line in BufReader::new(reader).split(b'\n') {
				let message = match line {
					Ok(line) => event(line),
					Err(error) => CommandEvent::Error(error.to_string()),
				};
				if tx.blocking_send(message).is_err() {
					break;
				}
			}
		})
	}
	let stdout = pipe(
		child.stdout.take().unwrap(),
		tx.clone(),
		CommandEvent::Stdout,
	);
	let stderr = pipe(
		child.stderr.take().unwrap(),
		tx.clone(),
		CommandEvent::Stderr,
	);
	let pid = child.id();
	std::thread::spawn(move || {
		let event = match desktop_drivers::wait_unreaped(pid) {
			Ok((code, signal)) => CommandEvent::Terminated(TerminatedPayload { code, signal }),
			Err(error) => CommandEvent::Error(error.to_string()),
		};
		let _ = stdout.join();
		let _ = stderr.join();
		let _ = tx.blocking_send(event);
	});
	Ok((rx, child))
}

const DAEMON_PORT: u16 = 9283;
const LOCAL_DAEMON_HOST: &str = "127.0.0.1";
// Must match DEVICE_COOKIE in packages/daemon/src/lib/pairing/upgrade-auth.ts.
const DEVICE_COOKIE: &str = "hyperneo_device";

#[derive(serde::Deserialize)]
struct RuntimeDescriptor {
	pid: u32,
	port: u16,
	url: Option<String>,
}

fn kill_sidecar<R: Runtime>(app: &tauri::AppHandle<R>) {
	#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
	if let Some(control) = app.try_state::<desktop_drivers::Control>() {
		tauri::async_runtime::block_on(control.shutdown());
	}
	if let Some(state) = app.try_state::<SidecarState>() {
		if let Ok(mut guard) = state.child.lock() {
			if let Some(child) = guard.take() {
				#[cfg(target_os = "macos")]
				{
					let mut child = child;
					let _ = child.kill();
					let _ = child.wait();
				}
				#[cfg(not(target_os = "macos"))]
				let _ = child.kill();
			}
		}
	}
}

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct DesktopSettingsFile {
	data_dir: Option<PathBuf>,
	port: Option<u16>,
	workspace: Option<PathBuf>,
	daemon_env: BTreeMap<String, String>,
}

struct DesktopSettings {
	data_dir: PathBuf,
	port: u16,
	workspace: PathBuf,
	daemon_env: BTreeMap<String, String>,
}

impl DesktopSettings {
	fn load() -> Result<Self, Box<dyn std::error::Error>> {
		let home = dirs::home_dir().ok_or("Could not find home directory")?;
		let settings_path = dirs::config_dir()
			.ok_or("Could not find configuration directory")?
			.join("io.hyperneo.app/settings.json");
		let file: DesktopSettingsFile = match std::fs::read_to_string(settings_path) {
			Ok(raw) => serde_json::from_str(&raw)?,
			Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
				DesktopSettingsFile::default()
			}
			Err(error) => return Err(error.into()),
		};
		let data_dir = std::env::var_os("HYPERNEO_DATA_DIR")
			.filter(|value| !value.is_empty())
			.map(PathBuf::from)
			.or(file.data_dir)
			.unwrap_or_else(|| home.join(".hyperneo"));
		let port = match std::env::var("HYPERNEO_DESKTOP_PORT") {
			Ok(value) if !value.is_empty() => value.parse()?,
			_ => file.port.unwrap_or(DAEMON_PORT),
		};
		let workspace = std::env::var_os("HYPERNEO_DESKTOP_WORKSPACE")
			.filter(|value| !value.is_empty())
			.map(PathBuf::from)
			.or(file.workspace)
			.unwrap_or_else(|| home.join(".hyperneo/workspace"));
		if !data_dir.is_absolute() || !workspace.is_absolute() || port == 0 {
			return Err("Desktop data directory and workspace must be absolute, and port must be nonzero".into());
		}
		Ok(Self {
			data_dir,
			port,
			workspace,
			daemon_env: file.daemon_env,
		})
	}

	fn runtime_descriptor_path(&self) -> PathBuf {
		self.data_dir.join("runtime.json")
	}

	fn has_local_data(&self) -> bool {
		let database = self
			.daemon_env
			.get("DB_PATH")
			.map(PathBuf::from)
			.unwrap_or_else(|| self.data_dir.join("data/daemon.db"));
		self.runtime_descriptor_path().exists() || database.exists()
	}

	fn sidecar_args(&self) -> [String; 4] {
		[
			"--port".into(),
			self.port.to_string(),
			"--workspace".into(),
			self.workspace.to_string_lossy().into_owned(),
		]
	}

	fn sidecar_env(&self) -> BTreeMap<String, String> {
		let mut env = self.daemon_env.clone();
		env.insert(
			"HYPERNEO_DATA_DIR".into(),
			self.data_dir.to_string_lossy().into_owned(),
		);
		env
	}
}

#[cfg(all(test, target_os = "macos"))]
mod startup_config_tests {
	use super::*;

	#[test]
	fn attach_uses_configured_data_directory() {
		if std::env::var_os("HYPERNEO_CONFIG_TEST_CHILD").is_none() {
			let result = std::process::Command::new(std::env::current_exe().unwrap())
				.args(["--exact", "startup_config_tests::attach_uses_configured_data_directory"])
				.env_clear()
				.env("HYPERNEO_CONFIG_TEST_CHILD", "1")
				.output()
				.unwrap();
			assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stdout));
			return;
		}
		let home = tempfile::tempdir().unwrap();
		let settings_dir = home.path().join("Library/Application Support/io.hyperneo.app");
		std::fs::create_dir_all(&settings_dir).unwrap();
		let data_dir = home.path().join("custom-data");
		let workspace = home.path().join("custom-workspace");
		std::fs::write(
			settings_dir.join("settings.json"),
			serde_json::json!({"dataDir": data_dir, "port": 9461, "workspace": workspace, "daemonEnv": {"DESKTOP_TEST_MARKER": "configured"}}).to_string(),
		)
		.unwrap();
		std::env::set_var("HOME", home.path());
		let settings = DesktopSettings::load().unwrap();
		assert_eq!(settings.runtime_descriptor_path(), data_dir.join("runtime.json"));
		std::fs::create_dir_all(&data_dir).unwrap();
		std::fs::write(data_dir.join("runtime.json"), r#"{"pid":1,"port":9461}"#).unwrap();
		assert_eq!(read_runtime_descriptor(&settings).unwrap().port, 9461);
		assert_eq!(daemon_url(settings.port), "http://127.0.0.1:9461");
		let output = std::process::Command::new("/bin/sh")
			.args(["-c", "printf '%s\\n' \"$@\" \"$HYPERNEO_DATA_DIR\" \"$DESKTOP_TEST_MARKER\"", "sidecar"])
			.args(settings.sidecar_args())
			.envs(settings.sidecar_env())
			.output()
			.unwrap();
		assert!(output.status.success());
		assert_eq!(String::from_utf8(output.stdout).unwrap(), format!("--port\n9461\n--workspace\n{}\n{}\nconfigured\n", workspace.display(), data_dir.display()));
		std::env::set_var("HYPERNEO_DESKTOP_PORT", "");
		assert_eq!(DesktopSettings::load().unwrap().port, 9461);
		std::fs::write(settings_dir.join("settings.json"), "{").unwrap();
		assert!(DesktopSettings::load().is_err());
	}
}

fn read_runtime_descriptor(settings: &DesktopSettings) -> Option<RuntimeDescriptor> {
	let path = settings.runtime_descriptor_path();
	let raw = std::fs::read_to_string(path).ok()?;
	serde_json::from_str(&raw).ok()
}

fn daemon_url(port: u16) -> String {
	format!("http://{LOCAL_DAEMON_HOST}:{port}")
}

// Bounded per attempt: an advertised host may be non-loopback, and a
// black-holed address would otherwise stall on the OS TCP timeout.
fn health_client() -> reqwest::Client {
	daemon_client().build().unwrap_or_else(|_| reqwest::Client::new())
}

fn joined_client() -> reqwest::Client {
	daemon_client()
		.connect_timeout(Duration::from_secs(5))
		.timeout(Duration::from_secs(5))
		.build()
		.unwrap_or_else(|_| reqwest::Client::new())
}

fn daemon_client() -> reqwest::ClientBuilder {
	reqwest::Client::builder()
		.connect_timeout(Duration::from_secs(2))
		.timeout(Duration::from_secs(2))
}

async fn probe_daemon(client: &reqwest::Client, url: &str, attempts: u32, delay: Duration) -> bool {
	let target = format!("{}/", url.trim_end_matches('/'));
	for attempt in 1..=attempts {
		tokio::time::sleep(delay).await;
		match client.get(&target).send().await {
			Ok(response) if response.status().is_success() => {
				log::info!("Daemon answered at {} after {} attempt(s)", target, attempt);
				return true;
			}
			_ => log::debug!("Waiting for daemon at {} (attempt {})", target, attempt),
		}
	}
	false
}

fn valid_device_secret(value: &str) -> bool {
	value.len() == 43
		&& value
			.bytes()
			.all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

async fn first_run_url(
	client: &reqwest::Client,
	daemon: &tauri::Url,
	settings: &DesktopSettings,
) -> Option<tauri::Url> {
	let mut setup = daemon.join("/setup").ok()?;
	let response = client.head(setup.clone()).send().await.ok()?;
	if response.status() != reqwest::StatusCode::NO_CONTENT || response.url() != &setup {
		return None;
	}
	let token = std::fs::read_to_string(settings.data_dir.join("setup-token")).ok()?;
	if !valid_device_secret(&token) {
		return None;
	}
	setup.set_fragment(Some(&token));
	Some(setup)
}

async fn needs_local_sign_in<R: Runtime>(
	window: &tauri::WebviewWindow<R>,
	client: &reqwest::Client,
	daemon: &tauri::Url,
) -> bool {
	// WebKit's URL-scoped lookup compares DNS domains, which IP addresses lack.
	let Ok(cookies) = window.cookies() else {
		log::warn!("Skipping local sign-in fallback because the webview cookies could not be read");
		return false;
	};
	let Some(cookie) = cookies.iter().find(|cookie| {
		cookie.name() == DEVICE_COOKIE
			&& cookie.domain() == Some(LOCAL_DAEMON_HOST)
			&& cookie.path() == Some("/")
	}) else {
		return true;
	};
	let Ok(target) = daemon.join("/ws") else {
		log::warn!("Skipping local sign-in fallback because the daemon probe URL is invalid");
		return false;
	};
	let probe = client
		.get(target)
		.header(reqwest::header::COOKIE, format!("{}={}", cookie.name(), cookie.value()))
		.send()
		.await;
	match probe.map(|response| response.status()) {
		Ok(reqwest::StatusCode::UNAUTHORIZED) => true,
		Ok(reqwest::StatusCode::NO_CONTENT) => false,
		Ok(status) => {
			log::warn!("Keeping the stored device cookie after the sign-in probe returned {status}");
			false
		}
		Err(_) => {
			log::warn!("Keeping the stored device cookie because the sign-in probe failed");
			false
		}
	}
}

fn authorize_local_device<R: Runtime>(window: &tauri::WebviewWindow<R>, settings: &DesktopSettings) {
	let Some(credential) = std::fs::read_to_string(settings.data_dir.join("local-rpc.credential"))
		.ok()
		.map(|raw| raw.trim().to_string())
		.filter(|value| valid_device_secret(value))
	else {
		log::warn!("No local device credential found; the window will show the pairing page");
		return;
	};
	let cookie = tauri::webview::cookie::Cookie::build((DEVICE_COOKIE, credential))
		.domain(LOCAL_DAEMON_HOST)
		.path("/")
		.http_only(true)
		.same_site(tauri::webview::cookie::SameSite::Strict)
		.build();
	if let Err(error) = window.set_cookie(cookie) {
		log::error!("Failed to sign the window in as the local device: {}", error);
	}
}

async fn navigate<R: Runtime>(
	window: &tauri::WebviewWindow<R>,
	url: &str,
	startup: &StartupState,
	settings: &DesktopSettings,
) {
	let parsed = tauri::Url::parse(url);
	let local_client = match &parsed {
		Ok(daemon) if daemon.host_str() == Some(LOCAL_DAEMON_HOST) => daemon_client()
			.no_proxy()
			.redirect(reqwest::redirect::Policy::none())
			.build()
			.inspect_err(|_| {
				log::warn!("Skipping local sign-in because the daemon probe client could not be created");
			})
			.ok(),
		_ => None,
	};
	let (setup, sign_in) = match (&parsed, local_client.as_ref()) {
		(Ok(daemon), Some(client)) => {
			let setup = first_run_url(client, daemon, settings).await;
			let sign_in = setup.is_none() && needs_local_sign_in(window, client, daemon).await;
			(setup, sign_in)
		}
		_ => (None, false),
	};
	if startup.finished.swap(true, Ordering::SeqCst) {
		return;
	}
	match parsed {
		Ok(parsed) => {
			desktop_join::grant_daemon_page(window, &parsed, false);
			if let Some(setup) = setup {
				if window.navigate(setup).is_err() {
					log::error!("Failed to open the first-run setup page");
				}
				return;
			}
			if sign_in {
				authorize_local_device(window, settings);
			} else if parsed.host_str() != Some(LOCAL_DAEMON_HOST) {
				log::warn!(
					"Automatic sign-in skipped for the advertised daemon host. Pair manually if prompted."
				);
			}
			if let Err(error) = window.navigate(parsed) {
				log::error!("Failed to navigate the window to {}: {}", url, error);
			}
		}
		Err(error) => log::error!("Invalid daemon URL '{}': {}", url, error),
	}
}

// Reached from Rust so it renders even if the splash's own script is blocked by
// the CSP: at worst the injected snippet mutates the DOM directly. The splash may
// not have parsed yet, so the snippet installs a hook and polls for the nodes.
fn reveal_startup_failure<R: Runtime>(window: &tauri::WebviewWindow<R>, message: &str) {
	let payload =
		serde_json::to_string(message).unwrap_or_else(|_| "\"HyperNeo could not start\"".into());
	let js = format!(
		"(function(){{var m={payload},tries=0;\
function apply(){{\
var s=document.getElementById('status'),sp=document.getElementById('spinner'),\
b=document.getElementById('error'),d=document.getElementById('error-detail');\
if(!b){{return false;}}\
if(typeof window.__hyperneoShowStartupError==='function'){{window.__hyperneoShowStartupError(m);return true;}}\
if(d)d.textContent=m;if(sp)sp.style.display='none';if(s)s.style.display='none';\
b.style.display='block';return true;}}\
if(!apply()){{var iv=setInterval(function(){{if(apply()||++tries>200)clearInterval(iv);}},50);}}}})();"
	);
	if let Err(error) = window.eval(js) {
		log::error!("Failed to surface the startup error in the window: {}", error);
	}
}

fn fail_startup<R: Runtime>(
	app: &tauri::AppHandle<R>,
	window: &tauri::WebviewWindow<R>,
	message: &str,
	startup: &StartupState,
) {
	if startup.finished.swap(true, Ordering::SeqCst) {
		return;
	}
	let full = match last_daemon_error(app) {
		Some(detail) => format!("{message}\n\nDaemon said: {detail}"),
		None => message.to_string(),
	};
	log::error!("{}", full);
	let _ = app.emit("hyperneo-start-failed", full.clone());
	reveal_startup_failure(window, &full);
}

fn show_main_window<R: Runtime>(app: &tauri::AppHandle<R>) {
	if let Some(window) = app.get_webview_window("main") {
		let _ = window.show();
		let _ = window.set_focus();
	}
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
	let builder = tauri::Builder::default();
	#[cfg(not(all(target_os = "macos", not(debug_assertions))))]
	let builder = builder.invoke_handler(tauri::generate_handler![
		desktop_permissions::desktop_permission_status,
		desktop_permissions::open_desktop_permission_settings,
		desktop_join::pending_choice,
		desktop_join::run_here,
		desktop_join::connect_server
	]);
	#[cfg(all(target_os = "macos", not(debug_assertions)))]
	let builder = builder.invoke_handler(tauri::generate_handler![
		desktop_permissions::open_desktop_permission_settings,
		permissions_page::desktop_setup_status,
		permissions_page::setup_locked_use,
		permissions_page::revoke_all_app_access,
		permissions_page::finish_desktop_setup,
		desktop_join::pending_choice,
		desktop_join::run_here,
		desktop_join::connect_server
	]);
	let app = builder
		.plugin(tauri_plugin_shell::init())
		.plugin(session_links::plugin())
		.plugin(approval::plugin())
		.plugin(tauri_plugin_notification::init())
		.plugin(tauri_plugin_global_shortcut::Builder::new().build())
		.manage(SidecarState {
			child: Default::default(),
		})
		.manage(StartupState::default())
		.manage(desktop_join::ChoiceGate::default())
		.setup(|app| {
			#[cfg(target_os = "macos")]
			{
				let requested = tauri::async_runtime::block_on(async { termination::requested() })?;
				let handle = app.handle().clone();
				tauri::async_runtime::spawn(async move {
					requested.await;
					handle.exit(0);
				});
			}
			// Setup logging.
			app.handle().plugin(
				tauri_plugin_log::Builder::default()
					.level(if cfg!(debug_assertions) {
						log::LevelFilter::Info
					} else {
						log::LevelFilter::Warn
					})
					.level_for("hyperneo_lib::desktop_drivers", log::LevelFilter::Info)
					.build(),
			)?;

			let settings = DesktopSettings::load();
			#[cfg(target_os = "macos")]
			if let Ok(settings) = &settings {
				if let Some(control) = tauri::async_runtime::block_on(desktop_drivers::Control::setup(
					Some(settings.data_dir.clone()),
					std::env::current_exe().map(|path| path.with_file_name("cua-driver")),
					"/usr/bin:/bin:/usr/sbin:/sbin".into(),
					app.state::<SidecarState>().child.clone(),
					{
						#[cfg(not(debug_assertions))]
						let ready = permissions_page::ready;
						#[cfg(debug_assertions)]
						let ready = || true;
						std::sync::Arc::new(ready)
					},
					{
						#[cfg(not(debug_assertions))]
						let show = {
							let handle = app.handle().clone();
							move || permissions_page::show_when_needed(&handle)
						};
						#[cfg(debug_assertions)]
						let show = || {};
						std::sync::Arc::new(show)
					},
				)) {
					app.manage(control);
				}
			}

			#[cfg(any(windows, target_os = "linux"))]
			if let Ok(settings) = &settings {
				match tauri::async_runtime::block_on(desktop_drivers::Control::setup(&settings.data_dir)) {
					Ok(control) => { app.manage(control); }
					Err(error) => log::warn!("Desktop control unavailable: {error}"),
				}
			}

			// System tray menu.
			let show_item = MenuItem::with_id(app, "show", "Show HyperNeo", true, None::<&str>)?;
			let hide_item = MenuItem::with_id(app, "hide", "Hide HyperNeo", true, None::<&str>)?;
			let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

			let servers = desktop_join::server_menu(app.handle())?;
			let menu = Menu::with_items(app, &[&show_item, &hide_item, &servers, &quit_item])?;
			app.manage(desktop_join::ServerMenu(servers));
			#[cfg(all(target_os = "macos", not(debug_assertions)))]
			if let Ok(settings) = &settings {
				let setup = MenuItem::with_id(app, "desktop_setup", "Set up desktop control…", true, None::<&str>)?;
				menu.insert(&setup, 2)?;
				let marker = settings.data_dir.join("desktop-setup-complete");
				let first_launch = !marker.exists();
				app.manage(permissions_page::SetupMarker(marker));
				if first_launch {
					if let Err(error) = permissions_page::show(app.handle(), false) {
						log::error!("Could not show desktop setup: {error}");
					}
				}
			}
			#[cfg(target_os = "macos")]
			let locked_use = match locked_use_install::app_bundle() {
				Some(bundle) => {
					let label = locked_use_install::label(locked_use_install::installed());
					let item = MenuItem::with_id(app, "locked_use", label, true, None::<&str>)?;
					menu.insert(&item, menu.items()?.len() - 1)?;
					app.manage(item.clone());
					Some((item, bundle))
				}
				None => None,
			};

			let _tray = TrayIconBuilder::new()
				.icon(app.default_window_icon().unwrap().clone())
				.menu(&menu)
				.on_menu_event(move |app, event| match event.id.as_ref() {
					#[cfg(all(target_os = "macos", not(debug_assertions)))]
					"desktop_setup" => {
						if let Err(error) = permissions_page::show(app, true) {
							log::error!("Could not show desktop setup: {error}");
						}
					}
					#[cfg(target_os = "macos")]
					"locked_use" => {
						if let Some((item, bundle)) = locked_use.clone() {
							std::thread::spawn(move || {
								let installed = locked_use_install::toggle(&bundle);
								let _ = item.set_text(locked_use_install::label(installed));
							});
						}
					}
					"show" => show_main_window(app),
					"hide" => {
						if let Some(window) = app.get_webview_window("main") {
							let _ = window.hide();
						}
					}
					"quit" => app.exit(0),
					id if id.starts_with("server:") => desktop_join::switch(app, id),
					_ => {}
				})
				.build(app)?;

			// Global shortcut: Cmd+Shift+K (macOS) / Ctrl+Shift+K (Windows/Linux).
			#[cfg(target_os = "macos")]
			let shortcut = Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyK);
			#[cfg(not(target_os = "macos"))]
			let shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyK);

			let app_handle = app.handle().clone();
			app.global_shortcut()
				.on_shortcut(shortcut, move |_app, _shortcut, _event| {
					if let Some(window) = app_handle.get_webview_window("main") {
						if window.is_visible().unwrap_or(false) {
							let _ = window.hide();
						} else {
							let _ = window.show();
							let _ = window.set_focus();
						}
					}
				})?;

			log::info!("Global shortcut registered: Cmd/Ctrl+Shift+K to toggle window");

			let settings = match settings {
				Ok(settings) => settings,
				Err(error) => {
					let window = app.get_webview_window("main").expect("Main window not found");
					fail_startup(
						app.handle(),
						&window,
						&format!("Invalid desktop startup settings: {error}"),
						&app.state::<StartupState>(),
					);
					return Ok(());
				}
			};

			// In release mode the desktop app owns the daemon lifecycle: it first
			// attaches to a daemon that is already running (advertised in
			// <data-dir>/runtime.json), and otherwise spawns the bundled sidecar.
			// Attach-first keeps the configured data dir off a running daemon's
			// SQLite PID lock; a stale or absent advert leaves the sidecar to fail
			// there, and that failure is reported in the window.
			// Debug builds follow the same attach-or-spawn path so a dev build can
			// start its own daemon, without a separate `make dev`.
			{
				use tauri_plugin_shell::process::CommandEvent;
				use tauri_plugin_shell::ShellExt;

				let app_handle = app.handle().clone();
				let window = app
					.get_webview_window("main")
					.expect("Main window not found");

				tauri::async_runtime::spawn(async move {
					let startup = app_handle.state::<StartupState>();
					let client = health_client();

					let joined = desktop_join::store_path().and_then(|path| desktop_join::last_joined(&path));
					let mut choice = desktop_join::decide_startup(settings.has_local_data(), joined);
					let mut unreachable = None;
					if let desktop_join::Startup::Joined(server) = &choice {
						let reopened = if probe_daemon(&joined_client(), &server.url, 3, Duration::from_millis(500)).await {
							desktop_join::open(&window, server)
						} else {
							Err(format!("{} did not answer", server.url))
						};
						match reopened {
							Ok(()) => return,
							Err(error) => {
								log::warn!("Could not reopen the joined HyperNeo, asking again: {error}");
								unreachable = Some(server.url.clone());
								choice = desktop_join::Startup::Ask;
							}
						}
					}
					match choice {
						desktop_join::Startup::Local | desktop_join::Startup::Joined(_) => {}
						desktop_join::Startup::Ask => {
							let chosen = app_handle.state::<desktop_join::ChoiceGate>().open(unreachable);
							desktop_join::ask(&window);
							if chosen.await.is_err() {
								return;
							}
						}
					}

					// 1. Prefer a daemon that is already running, so the desktop app
					// shares one dataset with a CLI or launchd daemon.
					if let Some(descriptor) = read_runtime_descriptor(&settings) {
						let url = descriptor
							.url
							.clone()
							.unwrap_or_else(|| daemon_url(descriptor.port));
						log::info!(
							"Found a running daemon advert (pid {}) at {}",
							descriptor.pid,
							url
						);
						if probe_daemon(&client, &url, 6, Duration::from_millis(200)).await {
							log::info!("Attaching to the running daemon at {}", url);
							navigate(&window, &url, &startup, &settings).await;
							return;
						}
						log::warn!("The advertised daemon at {} did not answer; spawning one", url);
					}

					// 2. Spawn the bundled `hyperneo` sidecar.
					let sidecar_command =
						match app_handle
							.shell()
							.sidecar("hyperneo")
							.map(|command| {
								command
									.args(settings.sidecar_args())
									.envs(settings.sidecar_env())
							}) {
							Ok(command) => command,
							Err(error) => {
								fail_startup(
									&app_handle,
									&window,
									&format!(
										"Could not prepare the bundled hyperneo daemon: {error}"
									),
									&startup,
								);
								return;
							}
						};

					#[cfg(target_os = "macos")]
					let spawned = spawn_sidecar(sidecar_command);
					#[cfg(not(target_os = "macos"))]
					let spawned = sidecar_command.spawn();
					let (mut rx, child) = match spawned {
						Ok(spawned) => spawned,
						Err(error) => {
							fail_startup(
								&app_handle,
								&window,
								&format!("Could not launch the bundled hyperneo daemon: {error}"),
								&startup,
							);
							return;
						}
					};

					// Stash the child so we can kill it on shutdown.
					if let Some(state) = app_handle.try_state::<SidecarState>() {
						if let Ok(mut guard) = state.child.lock() {
							*guard = Some(child);
						}
					}

					let handle_for_events = app_handle.clone();
					tauri::async_runtime::spawn(async move {
						while let Some(event) = rx.recv().await {
							match event {
								CommandEvent::Stdout(line_bytes) => {
									let line = String::from_utf8_lossy(&line_bytes);
									log::info!("[hyperneo] {}", line.trim());
								}
								CommandEvent::Stderr(line_bytes) => {
									let line = String::from_utf8_lossy(&line_bytes);
									log::error!("[hyperneo] {}", line.trim());
									remember_daemon_error(&handle_for_events, &line);
								}
								CommandEvent::Error(err) => {
									log::error!("[hyperneo] Error: {}", err);
								}
								CommandEvent::Terminated(payload) => {
									#[cfg(target_os = "macos")]
									if let Some(state) = handle_for_events.try_state::<SidecarState>() {
										if let Some(mut child) = state.child.lock().unwrap().take() {
											let _ = child.wait();
										}
									}
									log::warn!(
										"[hyperneo] Process terminated with code: {:?}",
										payload.code
									);
									let _ =
										handle_for_events.emit("hyperneo-terminated", payload.code);
									// Surface an early exit at once instead of letting the
									// splash spin until the readiness poll times out.
									if let (Some(state), Some(window)) = (
										handle_for_events.try_state::<StartupState>(),
										handle_for_events.get_webview_window("main"),
									) {
										let code = payload
											.code
											.map(|value| value.to_string())
											.unwrap_or_else(|| "unknown".to_string());
										fail_startup(
											&handle_for_events,
											&window,
											&format!(
												"The bundled hyperneo daemon exited before the UI was ready (exit code {code})."
											),
											&state,
										);
									}
								}
								_ => {}
							}
						}
					});

					log::info!("HyperNeo desktop app spawned the hyperneo daemon");

					// 3. Wait for the daemon, then move the webview off the splash.
					let url = daemon_url(settings.port);
					if probe_daemon(&client, &url, 30, Duration::from_millis(500)).await {
						navigate(&window, &url, &startup, &settings).await;
					} else {
						fail_startup(
							&app_handle,
							&window,
							"The bundled hyperneo daemon did not start within 15 seconds.",
							&startup,
						);
					}
				});
			}

			Ok(())
		})
		.on_window_event(|window, event| {
			// Close-to-tray in release builds; close-to-quit in debug for easier dev.
			if let tauri::WindowEvent::CloseRequested { api, .. } = event {
				#[cfg(not(debug_assertions))]
				{
					#[cfg(target_os = "macos")]
					if window.label() == permissions_page::WINDOW_LABEL {
						return;
					}
					let _ = window.hide();
					api.prevent_close();
				}
				#[cfg(debug_assertions)]
				{
					let _ = window;
					let _ = api;
				}
			}
		})
		.build(tauri::generate_context!())
		.expect("error while building tauri application");

	app.run(|app_handle, event| match event {
		tauri::RunEvent::Exit => {
			kill_sidecar(app_handle);
		}
		#[cfg(target_os = "macos")]
		tauri::RunEvent::Reopen { .. } => show_main_window(app_handle),
		_ => {}
	});
}
