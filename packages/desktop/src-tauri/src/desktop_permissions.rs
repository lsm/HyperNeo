#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesktopPermissionStatus {
    pub(crate) accessibility: bool,
    pub(crate) screen_recording: bool,
}

#[tauri::command]
pub(crate) fn desktop_permission_status() -> Option<DesktopPermissionStatus> {
    #[cfg(target_os = "macos")]
    {
        Some(macos::status())
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::DesktopPermissionStatus;
    use core_foundation::{
        base::TCFType,
        boolean::CFBoolean,
        dictionary::{CFDictionary, CFDictionaryRef},
        string::{CFString, CFStringRef},
    };
    use std::ffi::{c_char, c_void};

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> u8;
        fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> u8;
        static kAXTrustedCheckOptionPrompt: CFStringRef;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn CGRequestScreenCaptureAccess() -> bool;
    }

    fn screen_recording() -> bool {
        // The preflight API first shipped in macOS 10.15. Older hosts report unavailable.
        const RTLD_DEFAULT: *mut c_void = -2_isize as *mut c_void;
        let symbol = unsafe { dlsym(RTLD_DEFAULT, c"CGPreflightScreenCaptureAccess".as_ptr()) };
        if symbol.is_null() {
            return false;
        }
        let preflight = unsafe { std::mem::transmute::<_, unsafe extern "C" fn() -> bool>(symbol) };
        unsafe { preflight() }
    }

    pub(super) fn request(permission: &str) {
        match permission {
            "accessibility" => unsafe {
                let key = CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt);
                let options = CFDictionary::from_CFType_pairs(&[(key, CFBoolean::true_value())]);
                AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef());
            },
            "screenRecording" => unsafe {
                let _ = CGRequestScreenCaptureAccess();
            },
            _ => unreachable!(),
        }
    }

    pub(super) fn status() -> DesktopPermissionStatus {
        DesktopPermissionStatus {
            accessibility: unsafe { AXIsProcessTrusted() != 0 },
            screen_recording: screen_recording(),
        }
    }
}

#[cfg(any(target_os = "macos", test))]
fn open_desktop_permission_settings_with(
    permission: &str,
    request: impl FnOnce(&str),
    open: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    let pane = match permission {
        "accessibility" => "Privacy_Accessibility",
        "screenRecording" => "Privacy_ScreenCapture",
        _ => return Err("Unknown permission".into()),
    };
    request(permission);
    open(pane)
}

#[cfg(target_os = "macos")]
fn run_settings_command(command: &mut std::process::Command) -> std::io::Result<()> {
    command.status().map(|_| ())
}

#[cfg(target_os = "macos")]
extern "C" {
    fn hyperneo_show_permission_hint(screen_recording: bool, ready: extern "C" fn(bool) -> bool);
}

#[cfg(target_os = "macos")]
extern "C" fn permission_ready(screen_recording: bool) -> bool {
    let status = macos::status();
    if screen_recording {
        status.screen_recording
    } else {
        status.accessibility
    }
}

#[tauri::command]
pub(crate) fn open_desktop_permission_settings(
    app: tauri::AppHandle,
    permission: &str,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        open_desktop_permission_settings_with(permission, macos::request, |pane| {
            open_privacy_pane(pane)
        })?;
        let screen_recording = permission == "screenRecording";
        app.run_on_main_thread(move || unsafe {
            hyperneo_show_permission_hint(screen_recording, permission_ready);
        })
        .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, permission);
        Err("Desktop permissions are only available on macOS".into())
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn open_privacy_pane(pane: &str) -> Result<(), String> {
    run_settings_command(std::process::Command::new("/usr/bin/open").arg(format!(
        "x-apple.systempreferences:com.apple.preference.security?{pane}"
    )))
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn actions_for(permission: &str) -> Vec<String> {
        let actions = RefCell::new(Vec::new());
        open_desktop_permission_settings_with(
            permission,
            |value| actions.borrow_mut().push(format!("request:{value}")),
            |value| {
                actions.borrow_mut().push(format!("open:{value}"));
                Ok(())
            },
        )
        .unwrap();
        actions.into_inner()
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn settings_opener_is_reaped_after_exit() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let mut command = std::process::Command::new("/bin/sh");
        command
            .arg("-c")
            .arg("echo $$ > \"$1\"")
            .arg("fixture")
            .arg(&pid_file);
        run_settings_command(&mut command).unwrap();
        let pid: libc::pid_t = std::fs::read_to_string(pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let mut status = 0;
        assert_eq!(
            unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) },
            -1
        );
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
    }

    #[test]
    fn accessibility_requests_access_before_opening_settings() {
        assert_eq!(
            actions_for("accessibility"),
            ["request:accessibility", "open:Privacy_Accessibility"]
        );
    }

    #[test]
    fn screen_recording_requests_access_before_opening_settings() {
        assert_eq!(
            actions_for("screenRecording"),
            ["request:screenRecording", "open:Privacy_ScreenCapture"]
        );
    }
}
