use crate::{desktop_permissions, locked_use_install};
use std::{
    path::PathBuf,
    process::{Command, Stdio},
};
use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const PERMISSIONS_PAGE: &str = "permissions.html";
pub(crate) const WINDOW_LABEL: &str = "permissions";
pub(crate) struct SetupMarker(pub(crate) PathBuf);

#[derive(Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LockedUseStatus {
    installed: bool,
    guardian_accessibility: bool,
    guardian_input_monitoring: bool,
}

#[derive(serde::Serialize)]
pub(crate) struct SetupStatus {
    #[serde(flatten)]
    desktop: desktop_permissions::DesktopPermissionStatus,
    #[serde(flatten)]
    locked_use: LockedUseStatus,
}

fn setup_window(window: &WebviewWindow) -> Result<(), String> {
    (window.label() == WINDOW_LABEL)
        .then_some(())
        .ok_or_else(|| "Desktop setup is only available in the setup window".into())
}

fn guardian_setup(mode: &str) -> Result<LockedUseStatus, String> {
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let guardian = crate::desktop_drivers::locked_use_guardian(&exe);
    if !guardian.is_file() && mode == "--setup-status" {
        return Ok(LockedUseStatus::default());
    }
    let spawn = crate::desktop_drivers::spawn_lock();
    let child = Command::new(guardian)
        .arg(mode)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .spawn();
    drop(spawn);
    let output = child
        .and_then(|child| child.wait_with_output())
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(format!("Locked Use helper returned {}", output.status));
    }
    let mut status: LockedUseStatus =
        serde_json::from_slice(&output.stdout).map_err(|error| error.to_string())?;
    status.installed &= locked_use_install::installed();
    Ok(status)
}

#[tauri::command]
pub(crate) async fn desktop_setup_status(window: WebviewWindow) -> Result<SetupStatus, String> {
    setup_window(&window)?;
    tauri::async_runtime::spawn_blocking(|| {
        let desktop = desktop_permissions::desktop_permission_status().expect("macOS");
        let locked_use = if desktop.accessibility && desktop.screen_recording {
            guardian_setup("--setup-status")?
        } else {
            LockedUseStatus::default()
        };
        Ok(SetupStatus {
            desktop,
            locked_use,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn setup_locked_use(
    window: WebviewWindow,
    permission: String,
) -> Result<(), String> {
    setup_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || match permission.as_str() {
        "installed" => {
            let bundle = locked_use_install::app_bundle()
                .ok_or("Installing Locked Use requires a signed HyperNeo app")?;
            let installed = locked_use_install::install(&bundle);
            if let Some(item) = window.try_state::<tauri::menu::MenuItem<tauri::Wry>>() {
                let _ = item.set_text(locked_use_install::label(installed));
            }
            Ok(())
        }
        "guardianAccessibility" => {
            guardian_setup("--setup-accessibility")?;
            desktop_permissions::open_privacy_pane("Privacy_Accessibility")
        }
        "guardianInputMonitoring" => {
            guardian_setup("--setup-input-monitoring")?;
            desktop_permissions::open_privacy_pane("Privacy_ListenEvent")
        }
        _ => Err("Unknown Locked Use setup step".into()),
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn revoke_all_app_access(window: WebviewWindow) -> Result<(), String> {
    setup_window(&window)?;
    crate::desktop_drivers::revoke_all_app_access()
}

#[tauri::command]
pub(crate) fn finish_desktop_setup(
    window: WebviewWindow,
    marker: tauri::State<SetupMarker>,
) -> Result<(), String> {
    setup_window(&window)?;
    if let Some(parent) = marker.0.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::write(&marker.0, "").map_err(|error| error.to_string())?;
    window.close().map_err(|error| error.to_string())
}

pub(crate) fn ready() -> bool {
    desktop_permissions::desktop_permission_status()
        .is_none_or(|status| status.accessibility && status.screen_recording)
}

pub(crate) fn show_when_needed<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        if let Err(error) = show(&handle, false) {
            log::error!("Could not show desktop permissions: {error}");
        }
    }) {
        log::error!("Could not schedule desktop permissions: {error}");
    }
}

pub(crate) fn show<R: Runtime>(app: &AppHandle<R>, raise: bool) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        return show_if_hidden(!raise && window.is_visible()?, || {
            window.show()?;
            window.set_focus()
        });
    }
    WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::App(PERMISSIONS_PAGE.into()))
        .title("Set up desktop control")
        .inner_size(620.0, 620.0)
        .center()
        .build()?;
    Ok(())
}

fn show_if_hidden<E>(visible: bool, show: impl FnOnce() -> Result<(), E>) -> Result<(), E> {
    if !visible {
        show()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn visible_permission_window_is_not_raised_again() {
        let raised = std::cell::Cell::new(0);
        let raise = || {
            raised.set(raised.get() + 1);
            Ok::<(), ()>(())
        };
        super::show_if_hidden(true, raise).unwrap();
        assert_eq!(raised.get(), 0);
        super::show_if_hidden(false, raise).unwrap();
        assert_eq!(raised.get(), 1);
    }

    #[test]
    fn release_bundle_contains_the_permissions_page_at_its_window_url() {
        let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let assets = context.assets();
        assert!(assets.get(&super::PERMISSIONS_PAGE.into()).is_some());
        assert!(assets.get(&"permissions.js".into()).is_some());
        assert!(assets.get(&"loading/permissions.html".into()).is_none());
    }
}
