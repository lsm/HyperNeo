use core_foundation::{
    array::CFArray,
    base::{CFType, TCFType},
    dictionary::{CFDictionary, CFDictionaryRef},
    number::CFNumber,
    string::{CFString, CFStringRef},
    url::CFURL,
};
use core_graphics::window::{
    copy_window_info, kCGNullWindowID, kCGWindowListOptionAll, kCGWindowNumber, kCGWindowOwnerPID,
};
use security_framework::os::macos::code_signing::{
    Flags, GuestAttributes, SecCode, SecRequirement, SecStaticCode,
};
use serde_json::{json, Value};
use std::{ffi::c_void, str::FromStr};

const ANCHOR: &str = "anchor apple or (anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists) or (anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.9] exists)";

#[link(name = "Security", kind = "framework")]
extern "C" {
    static kSecCodeInfoIdentifier: CFStringRef;
    static kSecCodeInfoTeamIdentifier: CFStringRef;
    static kSecCodeInfoPList: CFStringRef;
    fn SecCodeCopySigningInformation(
        code: *const c_void,
        flags: u32,
        info: *mut CFDictionaryRef,
    ) -> i32;
    fn SecCodeCopyDesignatedRequirement(
        code: *const c_void,
        flags: u32,
        out: *mut *const c_void,
    ) -> i32;
    fn SecRequirementCopyString(
        requirement: *const c_void,
        flags: u32,
        out: *mut CFStringRef,
    ) -> i32;
}
#[link(name = "CoreServices", kind = "framework")]
extern "C" {
    fn LSCopyApplicationURLsForBundleIdentifier(
        id: CFStringRef,
        error: *mut c_void,
    ) -> *const c_void;
}

#[cfg(not(test))]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
}

#[cfg(not(test))]
pub(super) fn screen_locked() -> bool {
    screen_lock_state().unwrap_or(false)
}

#[cfg(not(test))]
pub(super) fn screen_lock_state() -> Option<bool> {
    use core_foundation::boolean::CFBoolean;

    let raw = unsafe { CGSessionCopyCurrentDictionary() };
    if raw.is_null() {
        return None;
    }
    let session: CFDictionary<CFString, CFType> =
        unsafe { CFDictionary::wrap_under_create_rule(raw) };
    Some(
        session
            .find(CFString::from_static_string("CGSSessionScreenIsLocked"))
            .is_some_and(|value| {
                value
                    .clone()
                    .downcast::<CFBoolean>()
                    .is_some_and(bool::from)
                    || value
                        .clone()
                        .downcast::<CFNumber>()
                        .and_then(|flag| flag.to_i64())
                        .is_some_and(|flag| flag != 0)
            }),
    )
}

pub(super) fn class(tool: &str) -> Option<&'static str> {
    Some(match tool {
        "list_windows" | "get_window_state" | "clipboard_status" | "zoom" => "observe",
        "launch_app" => "launch",
        "bring_to_front" | "click" | "double_click" | "right_click" | "drag" | "scroll" => {
            "pointer"
        }
        "type_text" | "press_key" | "set_value" | "open_tab" | "clipboard_clear"
        | "clipboard_save" => "keyboard",
        _ => return None,
    })
}

fn started_at(pid: i32) -> Option<(u64, u64)> {
    #[cfg(test)]
    if let Some(path) = std::env::var_os("FIXTURE_TARGET_BIRTH") {
        if let Ok(bytes) = std::fs::read(path) {
            if let Ok(value) = serde_json::from_slice::<Value>(&bytes) {
                if value["pid"] == pid {
                    return Some((value["seconds"].as_u64()?, value["microseconds"].as_u64()?));
                }
            }
        }
    }
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of_val(&info) as i32;
    let read = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast(),
            size,
        )
    };
    (read == size && info.pbi_pid as i32 == pid)
        .then_some((info.pbi_start_tvsec, info.pbi_start_tvusec))
}

struct Signer {
    bundle_id: String,
    team_id: Option<String>,
    requirement: String,
}

fn string(value: Option<CFType>) -> Option<String> {
    value
        .and_then(|value| value.downcast::<CFString>())
        .map(|value| value.to_string())
}

fn signer(code: *const c_void) -> Result<Signer, &'static str> {
    unsafe {
        let mut info: CFDictionaryRef = std::ptr::null();
        if SecCodeCopySigningInformation(code, 2, &mut info) != 0 || info.is_null() {
            return Err("target_unverified");
        }
        let info: CFDictionary<CFString, CFType> = TCFType::wrap_under_create_rule(info);
        let field = |key: CFStringRef| {
            info.find(CFString::wrap_under_get_rule(key))
                .map(|value| value.clone())
        };
        let identifier = string(field(kSecCodeInfoIdentifier)).ok_or("target_unverified")?;
        let bundle = field(kSecCodeInfoPList)
            .and_then(|plist| plist.downcast::<CFDictionary>())
            .and_then(|plist| {
                plist
                    .find(CFString::from_static_string("CFBundleIdentifier").as_CFTypeRef())
                    .map(|value| CFType::wrap_under_get_rule(*value))
            });
        match string(bundle) {
            Some(bundle) if bundle.eq_ignore_ascii_case(&identifier) => {}
            Some(_) => return Err("target_mismatch"),
            None => return Err("target_unverified"),
        }
        let mut requirement = std::ptr::null();
        if SecCodeCopyDesignatedRequirement(code, 0, &mut requirement) != 0 || requirement.is_null()
        {
            return Err("target_unverified");
        }
        let requirement: SecRequirement = TCFType::wrap_under_create_rule(requirement as _);
        let mut text: CFStringRef = std::ptr::null();
        if SecRequirementCopyString(requirement.as_concrete_TypeRef() as _, 0, &mut text) != 0
            || text.is_null()
        {
            return Err("target_unverified");
        }
        let text = CFString::wrap_under_create_rule(text).to_string();
        Ok(Signer {
            bundle_id: identifier,
            team_id: string(field(kSecCodeInfoTeamIdentifier)),
            requirement: text,
        })
    }
}

pub(super) fn matches_app(path: &str, bundle_id: &str, requirement: &str) -> bool {
    let Some(url) = CFURL::from_path(path, true) else {
        return false;
    };
    let Ok(code) = SecStaticCode::from_path(&url, Flags::NONE) else {
        return false;
    };
    let anchor = SecRequirement::from_str(ANCHOR).expect("valid anchor requirement");
    code.check_validity(Flags::STRICT_VALIDATE, &anchor).is_ok()
        && signer(code.as_concrete_TypeRef() as _).is_ok_and(|signer| {
            signer.bundle_id.eq_ignore_ascii_case(bundle_id) && signer.requirement == requirement
        })
}

fn owner(window: u32) -> Option<i32> {
    let owned = copy_window_info(kCGWindowListOptionAll, kCGNullWindowID)?;
    let windows: CFArray<CFDictionary<CFString, CFType>> =
        unsafe { CFArray::wrap_under_get_rule(owned.as_concrete_TypeRef()) };
    let number = |entry: &CFDictionary<CFString, CFType>, key| {
        entry
            .find(unsafe { CFString::wrap_under_get_rule(key) })
            .and_then(|value| value.downcast::<CFNumber>())
            .and_then(|value| value.to_i64())
    };
    windows.iter().find_map(|entry| {
        (number(&entry, unsafe { kCGWindowNumber }) == Some(window as i64))
            .then(|| number(&entry, unsafe { kCGWindowOwnerPID }).map(|pid| pid as i32))
            .flatten()
    })
}

pub(super) fn alive(instance: &Value, window: Option<u64>) -> bool {
    let Some(pid) = instance["pid"]
        .as_i64()
        .and_then(|pid| i32::try_from(pid).ok())
    else {
        return false;
    };
    let born = started_at(pid).map(|(seconds, microseconds)| {
        json!({"pid": pid, "startedAt": {"seconds": seconds, "microseconds": microseconds}})
    });
    if born.as_ref() != Some(instance) {
        return false;
    }
    #[cfg(test)]
    let _ = window;
    #[cfg(not(test))]
    if let Some(window) = window.and_then(|window| u32::try_from(window).ok()) {
        return owner(window) == Some(pid);
    }
    true
}

pub(super) fn resolve(tool: &str, arguments: &Value, instance: Option<&Value>) -> Value {
    let Some(class) = class(tool) else {
        return json!({"reason": "tool_not_allowed"});
    };
    let refuse = |reason: &str| json!({"reason": reason, "class": class});
    let anchor = SecRequirement::from_str(ANCHOR).expect("valid anchor requirement");
    if class == "launch" {
        let Some(bundle) = arguments["bundle_id"].as_str() else {
            return refuse("target_unverified");
        };
        let urls = unsafe {
            LSCopyApplicationURLsForBundleIdentifier(
                CFString::new(bundle).as_concrete_TypeRef(),
                std::ptr::null_mut(),
            )
        };
        if urls.is_null() {
            return refuse("target_unverified");
        }
        let urls: CFArray<CFURL> = unsafe { CFArray::wrap_under_create_rule(urls as _) };
        if urls.len() != 1 {
            return refuse("target_mismatch");
        }
        let url = urls.get(0).unwrap();
        let Ok(code) = SecStaticCode::from_path(&url, Flags::NONE) else {
            return refuse("target_unverified");
        };
        let signer = match signer(code.as_concrete_TypeRef() as _) {
            Ok(signer) if signer.bundle_id.eq_ignore_ascii_case(bundle) => signer,
            Ok(_) => return refuse("target_mismatch"),
            Err(reason) => return refuse(reason),
        };
        if code
            .check_validity(Flags::STRICT_VALIDATE, &anchor)
            .is_err()
        {
            return refuse("target_unverified");
        }
        return json!({"value": {
            "bundle_id": signer.bundle_id, "team_id": signer.team_id, "requirement": signer.requirement,
            "class": class, "path": url.to_path().map(|path| path.display().to_string())}});
    }
    let Some(pid) = arguments["pid"]
        .as_i64()
        .filter(|pid| *pid > 1 && *pid <= i32::MAX as i64)
        .map(|pid| pid as i32)
    else {
        return refuse("target_unverified");
    };
    if tool == "bring_to_front" && !arguments["window_id"].as_u64().is_some_and(|id| id > 0) {
        return refuse("target_unverified");
    }
    let Some(before) = started_at(pid) else {
        return refuse("target_unverified");
    };
    let observed =
        json!({"pid": pid, "startedAt": {"seconds": before.0, "microseconds": before.1}});
    if instance.is_some_and(|expected| expected != &observed) {
        return refuse("target_mismatch");
    }
    let mut attributes = GuestAttributes::new();
    attributes.set_pid(pid);
    let Ok(code) = SecCode::copy_guest_with_attribues(None, &attributes, Flags::NONE) else {
        return refuse("target_unverified");
    };
    let signer = signer(code.as_concrete_TypeRef() as _);
    let verified = code.check_validity(Flags::STRICT_VALIDATE, &anchor).is_ok();
    if started_at(pid) != Some(before) {
        return refuse("target_mismatch");
    }
    let signer = match signer {
        Ok(signer) if verified => signer,
        Ok(_) => return refuse("target_unverified"),
        Err(reason) => return refuse(reason),
    };
    let refuse =
        |reason: &str| json!({"reason": reason, "class": class, "bundle_id": signer.bundle_id});
    let window = match &arguments["window_id"] {
        Value::Null => None,
        value => match value.as_u64().and_then(|window| u32::try_from(window).ok()) {
            Some(window) => Some(window),
            None => return refuse("target_unverified"),
        },
    };
    if let Some(window) = window {
        match owner(window) {
            Some(owner) if owner == pid => {}
            Some(_) => return refuse("target_mismatch"),
            None => return refuse("target_unverified"),
        }
    }
    json!({"value": {"bundle_id": signer.bundle_id, "team_id": signer.team_id, "requirement": signer.requirement,
        "class": class, "instance": observed, "window_id": window}})
}

#[cfg(test)]
mod tests {
    #[test]
    fn launch_resolves_mixed_case_bundle_id_to_signed_identity() {
        use super::{json, resolve};

        let canonical = resolve(
            "launch_app",
            &json!({"bundle_id": "com.apple.calculator"}),
            None,
        );
        assert_eq!(canonical["value"]["bundle_id"], "com.apple.calculator");
        let mixed_case = resolve(
            "launch_app",
            &json!({"bundle_id": "com.apple.Calculator"}),
            None,
        );
        assert_eq!(mixed_case, canonical);
    }
}
