use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult};
use tauri::{plugin, Runtime, WebviewWindow, Window};

#[tauri::command]
async fn confirm<R: Runtime>(window: Window<R>, message: String) -> bool {
    AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title("HyperNeo")
        .set_description(message)
        .set_buttons(MessageButtons::OkCancel)
        .show()
        .await
        == MessageDialogResult::Ok
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn notify<R: Runtime>(window: WebviewWindow<R>, title: String, card: String) {
    use tauri::Manager;
    let app = if tauri::is_dev() {
        "com.apple.Terminal".to_string()
    } else {
        window.app_handle().config().identifier.clone()
    };
    std::thread::spawn(move || {
        let _ = notify_rust::set_application(&app);
        let Ok(banner) = notify_rust::Notification::new().summary(&title).show() else {
            return;
        };
        banner.wait_for_action(|action| {
            if action != "default" {
                return;
            }
            let _ = window.show();
            let _ = window.set_focus();
            if let Ok(card) = serde_json::to_string(&card) {
                let _ = window.eval(format!(
                    "if(typeof window.__hyperneoOpenApprovalCard==='function')window.__hyperneoOpenApprovalCard({card});"
                ));
            }
        });
    });
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn notify<R: Runtime>(_window: WebviewWindow<R>, _title: String, _card: String) {}

pub fn plugin<R: Runtime>() -> plugin::TauriPlugin<R> {
    plugin::Builder::new("approval")
        .invoke_handler(tauri::generate_handler![confirm, notify])
        .build()
}
