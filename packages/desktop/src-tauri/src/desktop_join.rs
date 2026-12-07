use std::path::{Path, PathBuf};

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
	let _ = (local_data, joined);
	todo!()
}

pub(crate) fn join_target(address: &str, code: &str) -> Result<(tauri::Url, String), String> {
	let _ = (address, code);
	todo!()
}

pub(crate) fn credential_from_set_cookie(header: &str) -> Option<String> {
	let _ = header;
	todo!()
}

pub(crate) fn last_joined(path: &Path) -> Option<JoinedServer> {
	let _ = path;
	todo!()
}

pub(crate) fn remember(path: &Path, server: &JoinedServer) -> std::io::Result<()> {
	let _ = (path, server);
	todo!()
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
		let (url, code) = join_target(" neo.example.ts.net/settings ", " ABC123 ").unwrap();
		assert_eq!(url.as_str(), "https://neo.example.ts.net/");
		assert_eq!(code, "ABC123");
		let (url, _) = join_target("http://100.64.0.9:9283/x?y", "ABC123").unwrap();
		assert_eq!(url.as_str(), "http://100.64.0.9:9283/");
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
}
