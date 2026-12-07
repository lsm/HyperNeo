use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::Runtime;

#[derive(Default)]
pub(crate) struct ChoiceGate(Mutex<Option<Choice>>);

struct Choice {
	run_here: tokio::sync::oneshot::Sender<()>,
	unreachable: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingChoice {
	unreachable: Option<String>,
}

impl ChoiceGate {
	pub(crate) fn open(&self, unreachable: Option<String>) -> tokio::sync::oneshot::Receiver<()> {
		let (run_here, chosen) = tokio::sync::oneshot::channel();
		if let Ok(mut pending) = self.0.lock() {
			*pending = Some(Choice { run_here, unreachable });
		}
		chosen
	}

	fn pending(&self) -> Option<PendingChoice> {
		let pending = self.0.lock().ok()?;
		pending.as_ref().map(|choice| PendingChoice { unreachable: choice.unreachable.clone() })
	}

	fn close(&self) -> Option<Choice> {
		self.0.lock().ok().and_then(|mut pending| pending.take())
	}
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JoinedServer {
	pub url: String,
	pub device_id: String,
	pub credential: String,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Startup {
	Local,
	Joined(JoinedServer),
	Ask,
}

pub(crate) fn decide_startup(local_data: bool, joined: Option<JoinedServer>) -> Startup {
	match (local_data, joined) {
		(true, _) => Startup::Local,
		(false, Some(server)) => Startup::Joined(server),
		(false, None) => Startup::Ask,
	}
}

pub(crate) fn join_target(address: &str, code: &str) -> Result<(tauri::Url, String), String> {
	let code = code.trim();
	if code.is_empty() {
		return Err("An address alone cannot join. Make a pairing code on a device already paired with that HyperNeo and enter it here.".into());
	}
	let address = address.trim();
	let address = if address.contains("://") {
		address.to_string()
	} else {
		format!("https://{address}")
	};
	let url = tauri::Url::parse(&address).map_err(|_| "Enter the address of the other computer's HyperNeo.".to_string())?;
	if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
		return Err("Enter an http or https address for the other computer's HyperNeo.".into());
	}
	let origin = tauri::Url::parse(&url.origin().ascii_serialization())
		.map_err(|_| "Enter the address of the other computer's HyperNeo.".to_string())?;
	Ok((origin, code.to_string()))
}

pub(crate) fn credential_from_set_cookie(header: &str) -> Option<String> {
	let pair = header.split(';').next()?.trim();
	let value = pair.strip_prefix(crate::DEVICE_COOKIE)?.strip_prefix('=')?;
	crate::valid_device_secret(value).then(|| value.to_string())
}

fn read_joined(path: &Path) -> Vec<JoinedServer> {
	std::fs::read_to_string(path)
		.ok()
		.and_then(|raw| serde_json::from_str(&raw).ok())
		.unwrap_or_default()
}

pub(crate) fn last_joined(path: &Path) -> Option<JoinedServer> {
	read_joined(path).pop()
}

pub(crate) fn remember(path: &Path, server: &JoinedServer) -> std::io::Result<()> {
	let mut servers = read_joined(path);
	servers.retain(|known| known.url != server.url);
	servers.push(server.clone());
	if let Some(dir) = path.parent() {
		std::fs::create_dir_all(dir)?;
	}
	let mut options = std::fs::OpenOptions::new();
	options.write(true).create(true).truncate(true);
	#[cfg(unix)]
	std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
	let file = options.open(path)?;
	#[cfg(unix)]
	std::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
	serde_json::to_writer(file, &servers)?;
	Ok(())
}

fn refusal(status: reqwest::StatusCode, error: Option<&str>, retry_after_ms: Option<u64>) -> String {
	match (status.as_u16(), error) {
		(429, _) => {
			let minutes = retry_after_ms.unwrap_or(60_000).div_ceil(60_000).max(1);
			let unit = if minutes == 1 { "minute" } else { "minutes" };
			format!("Too many tries. Try again in {minutes} {unit}.")
		}
		(_, Some("awaiting_approval")) => {
			"That code still needs approval. Allow it on the paired device, then try again.".into()
		}
		(_, Some("non_human_code_in_browser")) => {
			"That code is not for a person's device. Make a pairing code for this computer.".into()
		}
		_ => "That pairing code was not accepted. Make a new one on the paired device.".into(),
	}
}

async fn redeem(server: &tauri::Url, code: &str) -> Result<JoinedServer, String> {
	let unreachable = || {
		"Could not reach that HyperNeo. Check the address and that this computer can reach it."
			.to_string()
	};
	let client = reqwest::Client::builder()
		.connect_timeout(Duration::from_secs(5))
		.timeout(Duration::from_secs(20))
		.redirect(reqwest::redirect::Policy::none())
		.build()
		.map_err(|_| unreachable())?;
	let response = client
		.post(server.join("/pair").map_err(|_| unreachable())?)
		.header(reqwest::header::ORIGIN, server.origin().ascii_serialization())
		.json(&serde_json::json!({ "code": code, "name": "HyperNeo Desktop" }))
		.send()
		.await
		.map_err(|_| unreachable())?;
	let status = response.status();
	let credential = response
		.headers()
		.get_all(reqwest::header::SET_COOKIE)
		.iter()
		.filter_map(|value| value.to_str().ok())
		.find_map(credential_from_set_cookie);
	let body: serde_json::Value = response.json().await.unwrap_or_default();
	match (status.is_success(), credential, body["deviceId"].as_str()) {
		(true, Some(credential), Some(device_id)) => Ok(JoinedServer {
			url: server.to_string(),
			device_id: device_id.into(),
			credential,
		}),
		_ => Err(refusal(status, body["error"].as_str(), body["retryAfterMs"].as_u64())),
	}
}

pub(crate) fn open<R: Runtime>(
	window: &tauri::WebviewWindow<R>,
	server: &JoinedServer,
) -> Result<(), String> {
	let url = tauri::Url::parse(&server.url).map_err(|error| error.to_string())?;
	let host = url.host_str().ok_or("The joined server has no host")?.to_string();
	let mut cookie = tauri::webview::cookie::Cookie::build((crate::DEVICE_COOKIE, server.credential.clone()))
		.domain(host)
		.path("/")
		.http_only(true)
		.same_site(tauri::webview::cookie::SameSite::Strict)
		.build();
	if url.scheme() == "https" {
		cookie.set_secure(true);
	}
	window.set_cookie(cookie).map_err(|error| error.to_string())?;
	grant_daemon_page(window, &url);
	window.navigate(url).map_err(|error| error.to_string())
}

fn grant_daemon_page<R: Runtime>(window: &tauri::WebviewWindow<R>, url: &tauri::Url) {
	if matches!(url.host_str(), Some("localhost" | "127.0.0.1")) {
		return;
	}
	let capability = tauri::ipc::CapabilityBuilder::new("joined-daemon-page")
		.window(window.label())
		.remote(format!("{}/*", url.origin().ascii_serialization()))
		.permission("core:window:allow-start-dragging")
		.permission("core:window:allow-internal-toggle-maximize")
		.permission("session-links:allow-open")
		.permission("shell:allow-open");
	if let Err(error) = tauri::Manager::add_capability(window, capability) {
		log::warn!("Could not grant the joined HyperNeo its window permissions: {error}");
	}
}

pub(crate) fn ask<R: Runtime>(window: &tauri::WebviewWindow<R>) {
	let js = "if(typeof window.__hyperneoOfferChoice==='function')window.__hyperneoOfferChoice();";
	if let Err(error) = window.eval(js) {
		log::error!("Could not show the first-launch choice: {error}");
	}
}

#[tauri::command]
pub(crate) fn pending_choice(gate: tauri::State<'_, ChoiceGate>) -> Option<PendingChoice> {
	let pending = gate.pending();
	if pending.is_some() {
		log::info!("The splash is showing the first-launch choice");
	}
	pending
}

#[tauri::command]
pub(crate) fn run_here(gate: tauri::State<'_, ChoiceGate>) -> bool {
	gate.close().is_some_and(|choice| choice.run_here.send(()).is_ok())
}

#[tauri::command]
pub(crate) async fn connect_server(
	window: tauri::WebviewWindow,
	gate: tauri::State<'_, ChoiceGate>,
	address: String,
	code: String,
) -> Result<(), String> {
	if gate.pending().is_none() {
		return Err("HyperNeo is already set up on this computer.".into());
	}
	let (server, code) = join_target(&address, &code)?;
	let joined = redeem(&server, &code).await?;
	if gate.pending().is_none() {
		return Err("HyperNeo is already starting on this computer.".into());
	}
	let path = store_path().ok_or("Could not find the settings folder")?;
	remember(&path, &joined).map_err(|error| format!("Could not save the joined server: {error}"))?;
	open(&window, &joined)?;
	gate.close();
	Ok(())
}

pub(crate) fn store_path() -> Option<PathBuf> {
	dirs::config_dir().map(|dir| dir.join("io.hyperneo.app/servers.json"))
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
	use super::*;

	fn server(url: &str, device: &str) -> JoinedServer {
		JoinedServer {
			url: url.into(),
			device_id: device.into(),
			credential: "c".repeat(43),
		}
	}

	#[test]
	fn first_launch_asks_and_local_data_or_a_joined_server_skips_the_question() {
		assert_eq!(decide_startup(false, None), Startup::Ask);
		assert_eq!(decide_startup(true, Some(server("https://a", "d"))), Startup::Local);
		assert_eq!(
			decide_startup(false, Some(server("https://a", "d"))),
			Startup::Joined(server("https://a", "d"))
		);
	}

	#[test]
	fn an_address_alone_cannot_start_pairing() {
		let refused = join_target("https://neo.example.ts.net", "  ").unwrap_err();
		assert!(refused.contains("pairing code"), "{refused}");
		assert!(join_target("", "ABC123").is_err());
		assert!(join_target("ftp://neo.example", "ABC123").is_err());
	}

	#[test]
	fn the_address_becomes_the_server_origin() {
		let (url, join) = join_target(" neo.example.ts.net/settings ", " ABC123 ").unwrap();
		assert_eq!(url.as_str(), "https://neo.example.ts.net/");
		assert_eq!(join, Join::Code("ABC123".into()));
		let (url, _) = join_target("http://100.64.0.9:9283/x?y", "ABC123").unwrap();
		assert_eq!(url.as_str(), "http://100.64.0.9:9283/");
	}

	#[test]
	fn a_ticket_link_carries_its_own_address() {
		let link = "hyperneo://pair2?v=2&t=TICKET-abcdefghijklmnop&a=https%3A%2F%2Fneo.example.ts.net%2Fx";
		for (address, code) in [("", link), (link, ""), ("https://other.example", link)] {
			let (url, join) = join_target(address, code).unwrap();
			assert_eq!(url.as_str(), "https://neo.example.ts.net/");
			assert_eq!(join, Join::Ticket("TICKET-abcdefghijklmnop".into()));
		}
		assert!(join_target("", "hyperneo://pair2?v=3&t=TICKET-abcdefghijklmnop&a=https%3A%2F%2Fa").is_err());
		assert!(join_target("", "hyperneo://pair2?v=2&a=https%3A%2F%2Fa").is_err());
		assert!(join_target("", "hyperneo://pair2?v=2&t=TICKET-abcdefghijklmnop").is_err());
	}

	#[test]
	fn a_ticket_refusal_says_what_the_owner_did() {
		let forbidden = reqwest::StatusCode::FORBIDDEN;
		assert!(refusal(forbidden, Some("ticket_unusable"), None).contains("link"));
		assert!(refusal(forbidden, Some("denied"), None).contains("declined"));
		assert!(refusal(forbidden, Some("expired"), None).contains("expired"));
		assert!(refusal(reqwest::StatusCode::NOT_FOUND, Some("not_found"), None).contains("pairing code instead"));
	}

	#[test]
	fn a_rate_limit_names_the_wait_the_server_gave() {
		let limited = reqwest::StatusCode::TOO_MANY_REQUESTS;
		assert_eq!(refusal(limited, Some("pairing_locked"), Some(14 * 60_000 + 1)), "Too many tries. Try again in 15 minutes.");
		assert_eq!(refusal(limited, Some("pairing_rate_limited"), Some(20_000)), "Too many tries. Try again in 1 minute.");
	}

	#[test]
	fn the_device_credential_comes_from_the_paired_cookie() {
		let secret = "a".repeat(43);
		assert_eq!(
			credential_from_set_cookie(&format!("hyperneo_device={secret}; Path=/; HttpOnly")),
			Some(secret)
		);
		assert_eq!(credential_from_set_cookie("other=1; Path=/"), None);
		assert_eq!(credential_from_set_cookie("hyperneo_device=short; Path=/"), None);
	}

	#[tokio::test]
	#[ignore = "needs a live daemon; run by .claude/skills/verify/desktop-join.sh"]
	async fn joins_a_live_daemon_with_a_pairing_code() {
		let address = std::env::var("VERIFY_JOIN_ADDRESS").unwrap();
		let code = std::env::var("VERIFY_JOIN_CODE").unwrap();
		assert!(join_target(&address, "").is_err());
		let (server, code) = join_target(&address, &code).unwrap();
		let joined = join(&server, &code).await.unwrap();
		remember(&store_path().unwrap(), &joined).unwrap();
		let reused = join(&server, &code).await.unwrap_err();
		assert!(reused.contains("not accepted"), "{reused}");
	}

	#[tokio::test]
	#[ignore = "needs a live daemon and its owner's Allow; run by .claude/skills/verify/desktop-join.sh"]
	async fn joins_a_live_daemon_with_a_ticket_link() {
		let link = std::env::var("VERIFY_JOIN_LINK").unwrap();
		let (server, ticket) = join_target("", &link).unwrap();
		let joined = join(&server, &ticket).await.unwrap();
		remember(&store_path().unwrap(), &joined).unwrap();
		let reused = join(&server, &ticket).await.unwrap_err();
		assert!(reused.contains("already used"), "{reused}");
	}

	#[test]
	fn joined_servers_are_remembered_owner_only_and_the_latest_opens() {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("app/servers.json");
		assert_eq!(last_joined(&path), None);
		remember(&path, &server("https://a/", "d1")).unwrap();
		remember(&path, &server("https://b/", "d2")).unwrap();
		remember(&path, &server("https://a/", "d3")).unwrap();
		assert_eq!(last_joined(&path), Some(server("https://a/", "d3")));
		let saved: Vec<JoinedServer> =
			serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
		assert_eq!(saved.len(), 2);
		#[cfg(unix)]
		{
			use std::os::unix::fs::PermissionsExt;
			let mode = std::fs::metadata(&path).unwrap().permissions().mode();
			assert_eq!(mode & 0o777, 0o600);
		}
	}

	#[test]
	fn a_switched_server_is_the_one_the_next_launch_opens() {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("servers.json");
		remember(&path, &server("https://a/", "d1")).unwrap();
		remember(&path, &server("https://b/", "d2")).unwrap();
		assert_eq!(joined_servers(&path).len(), 2);
		assert_eq!(switch_to(&path, "https://a/"), Some(server("https://a/", "d1")));
		assert_eq!(last_joined(&path), Some(server("https://a/", "d1")));
		assert_eq!(switch_to(&path, "https://gone/"), None);
		assert_eq!(last_joined(&path), Some(server("https://a/", "d1")));
	}
}
