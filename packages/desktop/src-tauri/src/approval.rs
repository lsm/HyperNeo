use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult};
use tauri::{plugin, Runtime, Window};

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

pub fn plugin<R: Runtime>() -> plugin::TauriPlugin<R> {
    plugin::Builder::new("approval")
        .invoke_handler(tauri::generate_handler![confirm])
        .build()
}
