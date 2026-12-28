use core_foundation::{
    array::CFArray,
    base::{CFType, TCFType},
    data::CFData,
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
use std::{
    ffi::{c_void, CStr, OsStr},
    os::unix::ffi::OsStrExt,
    path::Path,
    str::FromStr,
};

const ANCHOR: &str = "anchor apple or (anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists) or (anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.9] exists)";
const SIGNING_INFORMATION: u32 = 1 << 1;
const INTERNAL_INFORMATION: u32 = 1;
const CS_OPS_CDHASH: u32 = 5;
const CDHASH_LEN: usize = 20;
#[cfg(test)]
const NESTED_FIXTURE_ID: &str = "org.hyperneo.fixture.nested-window";

extern "C" {
    fn csops(pid: i32, operation: u32, buffer: *mut c_void, size: usize) -> i32;
}

#[link(name = "Security", kind = "framework")]
extern "C" {
    static kSecCodeInfoIdentifier: CFStringRef;
    static kSecCodeInfoTeamIdentifier: CFStringRef;
    static kSecCodeInfoPList: CFStringRef;
    static kSecCodeInfoUnique: CFStringRef;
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

fn signing_info(code: *const c_void, flags: u32) -> Option<CFDictionary> {
    let mut info: CFDictionaryRef = std::ptr::null();
    if unsafe { SecCodeCopySigningInformation(code, flags, &mut info) } != 0 || info.is_null() {
        return None;
    }
    Some(unsafe { CFDictionary::wrap_under_create_rule(info) })
}

fn field(info: &CFDictionary, key: CFStringRef) -> Option<CFType> {
    info.find(key.cast::<c_void>())
        .map(|value| unsafe { CFType::wrap_under_get_rule(*value) })
}

fn entry(info: &CFDictionary, key: &str) -> Option<CFType> {
    field(info, CFString::new(key).as_concrete_TypeRef())
}

fn bundle_id(plist: CFType) -> Option<String> {
    string(entry(
        &plist.downcast::<CFDictionary>()?,
        "CFBundleIdentifier",
    ))
}

fn identity(code: *const c_void, info: &CFDictionary) -> Option<Signer> {
    unsafe {
        let identifier = string(field(info, kSecCodeInfoIdentifier))?;
        let mut requirement = std::ptr::null();
        if SecCodeCopyDesignatedRequirement(code, 0, &mut requirement) != 0 || requirement.is_null()
        {
            return None;
        }
        let requirement: SecRequirement = TCFType::wrap_under_create_rule(requirement as _);
        let mut text: CFStringRef = std::ptr::null();
        if SecRequirementCopyString(requirement.as_concrete_TypeRef() as _, 0, &mut text) != 0
            || text.is_null()
        {
            return None;
        }
        let text = CFString::wrap_under_create_rule(text).to_string();
        let team_id = string(field(info, kSecCodeInfoTeamIdentifier));
        #[cfg(test)]
        let team_id = team_id.or_else(|| {
            // The synthetic ad hoc executable has no team metadata.
            (identifier == NESTED_FIXTURE_ID && std::env::var_os("FIXTURE_NESTED_TARGET").is_some())
                .then(|| "TESTWINDOW".into())
        });
        Some(Signer {
            bundle_id: identifier,
            team_id,
            requirement: text,
        })
    }
}

fn signer(
    code: *const c_void,
    process: Option<(i32, &SecRequirement)>,
) -> Result<Signer, &'static str> {
    let info = signing_info(code, SIGNING_INFORMATION).ok_or("target_unverified")?;
    let mut signer = identity(code, &info).ok_or("target_unverified")?;
    if let Some(plist) = field(&info, unsafe { kSecCodeInfoPList }) {
        let declared = bundle_id(plist).ok_or("target_unverified")?;
        if !declared.eq_ignore_ascii_case(&signer.bundle_id) {
            return Err("target_mismatch");
        }
    } else {
        let (pid, anchor) = process.ok_or("target_unverified")?;
        signer.bundle_id = nested_bundle(pid, anchor, &info, &signer).ok_or("target_unverified")?;
    }
    Ok(signer)
}

fn nested_bundle(
    pid: i32,
    anchor: &SecRequirement,
    running_info: &CFDictionary,
    running: &Signer,
) -> Option<String> {
    let team = running.team_id.as_deref().filter(|team| !team.is_empty())?;
    let signature_hash =
        field(running_info, unsafe { kSecCodeInfoUnique })?.downcast::<CFData>()?;
    let mut executable = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let length =
        unsafe { libc::proc_pidpath(pid, executable.as_mut_ptr().cast(), executable.len() as u32) };
    if length <= 0 {
        return None;
    }
    let executable = Path::new(OsStr::from_bytes(
        CStr::from_bytes_until_nul(&executable).ok()?.to_bytes(),
    ));
    let app = executable.ancestors().skip(1).find(|path| {
        path.extension()
            .is_some_and(|ext| ext.as_bytes().eq_ignore_ascii_case(b"app"))
    })?;
    let relative = executable
        .strip_prefix(app.join("Contents"))
        .ok()?
        .to_str()?;
    let url = CFURL::from_path(app, true)?;
    let code = SecStaticCode::from_path(&url, Flags::NONE).ok()?;
    code.check_validity(Flags::STRICT_VALIDATE, anchor).ok()?;
    let raw = code.as_concrete_TypeRef() as _;
    // Read CodeResources from the same validated Security.framework object.
    let info = signing_info(raw, SIGNING_INFORMATION | INTERNAL_INFORMATION)?;
    let bundle = identity(raw, &info)?;
    let declared = bundle_id(field(&info, unsafe { kSecCodeInfoPList })?)?;
    if declared.is_empty()
        || declared != bundle.bundle_id
        || declared != running.bundle_id
        || bundle.team_id.as_deref() != Some(team)
        || bundle.requirement != running.requirement
    {
        return None;
    }
    let resources = entry(&info, "ResourceDirectory")?.downcast::<CFDictionary>()?;
    let files = entry(&resources, "files2")?.downcast::<CFDictionary>()?;
    let seal = entry(&files, relative)?.downcast::<CFDictionary>()?;
    let sealed_hash = entry(&seal, "cdhash")?.downcast::<CFData>()?;
    if string(entry(&seal, "requirement"))? != running.requirement {
        return None;
    }
    // Unique describes the on-disk signature. Check the live process as well.
    let mut live_hash = [0u8; CDHASH_LEN];
    if unsafe {
        csops(
            pid,
            CS_OPS_CDHASH,
            live_hash.as_mut_ptr().cast(),
            live_hash.len(),
        )
    } != 0
        || live_hash != signature_hash.bytes()
        || live_hash != sealed_hash.bytes()
    {
        return None;
    }
    Some(declared)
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
        && signer(code.as_concrete_TypeRef() as _, None).is_ok_and(|signer| {
            signer.bundle_id.eq_ignore_ascii_case(bundle_id) && signer.requirement == requirement
        })
}

fn system_panel(path: &[u8], layer: i64, alpha: f64, width: f64, height: f64) -> bool {
    const SECURITY: &[u8] = b"/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent";
    const NOTIFICATIONS: &[u8] = b"/System/Library/CoreServices/UserNotificationCenter.app/Contents/MacOS/UserNotificationCenter";

    alpha > 0.
        && width >= 40.
        && height >= 40.
        && matches!((path, layer), (SECURITY, 1000 | 8) | (NOTIFICATIONS, 8))
}

// The driver's app listing skips SecurityAgent's elevated panels. Return only
// presence, never a window identity, title or input target outside the todo.
pub(super) fn system_dialog_visible() -> bool {
    use core_graphics::{
        geometry::CGRect,
        window::{
            kCGWindowAlpha, kCGWindowBounds, kCGWindowLayer, kCGWindowListOptionOnScreenOnly,
        },
    };

    let Some(owned) = copy_window_info(kCGWindowListOptionOnScreenOnly, kCGNullWindowID) else {
        return false;
    };
    let windows: CFArray<CFDictionary<CFString, CFType>> =
        unsafe { CFArray::wrap_under_get_rule(owned.as_concrete_TypeRef()) };
    let panel = |entry: &CFDictionary<CFString, CFType>| -> Option<bool> {
        let field = |key| {
            entry
                .find(unsafe { CFString::wrap_under_get_rule(key) })
                .map(|v| v.clone())
        };
        let number = |key| field(key)?.downcast::<CFNumber>();
        let layer = number(unsafe { kCGWindowLayer })?.to_i64()?;
        if !matches!(layer, 8 | 1000) {
            return None;
        }
        let pid = i32::try_from(number(unsafe { kCGWindowOwnerPID })?.to_i64()?).ok()?;
        let alpha = number(unsafe { kCGWindowAlpha })?.to_f64()?;
        let bounds = field(unsafe { kCGWindowBounds })?.downcast::<CFDictionary>()?;
        let size = CGRect::from_dict_representation(&bounds)?.size;
        let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        let len = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
        Some(system_panel(
            path.get(..usize::try_from(len).ok()?)?,
            layer,
            alpha,
            size.width,
            size.height,
        ))
    };
    windows.iter().any(|entry| panel(&entry) == Some(true))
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

pub(super) fn alive(instance: &Value, window: u32) -> bool {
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
    owner(window) == Some(pid)
}

pub(super) fn resolve(tool: &str, arguments: &Value, instance: Option<&Value>) -> Value {
    resolve_target(tool, arguments, instance, true)
}

// Cleanup must still find managed tabs opened in other profiles before an upgrade.
// Only a host record supplies this target, never worker arguments.
pub(super) fn recorded_window(record: &super::tabs::Opened, id: Option<u32>) -> Value {
    resolve_target(
        if id.is_some() {
            "get_window_state"
        } else {
            "list_windows"
        },
        &json!({"pid": record.pid, "window_id": id}),
        record.instance.as_ref(),
        false,
    )
}

fn empty_bundle(url: &CFURL) -> bool {
    let Some(path) = url.to_path() else {
        return false;
    };
    let contents = path.join("Contents");
    if !matches!(contents.join("Info.plist").try_exists(), Ok(false)) {
        return false;
    }
    match std::fs::read_dir(contents.join("MacOS")) {
        Ok(mut entries) => entries.next().is_none(),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

fn resolve_launch(bundle: &str, urls: &CFArray<CFURL>, anchor: &SecRequirement) -> Value {
    let class = "launch";
    let refuse = |reason: &str| json!({"reason": reason, "class": class});
    let mut candidates = urls.iter().filter(|url| !empty_bundle(url));
    let (Some(url), None) = (candidates.next(), candidates.next()) else {
        return refuse("target_mismatch");
    };
    let Ok(code) = SecStaticCode::from_path(&url, Flags::NONE) else {
        return refuse("target_unverified");
    };
    let signer = match signer(code.as_concrete_TypeRef() as _, None) {
        Ok(signer) if signer.bundle_id.eq_ignore_ascii_case(bundle) => signer,
        Ok(_) => return refuse("target_mismatch"),
        Err(reason) => return refuse(reason),
    };
    if code.check_validity(Flags::STRICT_VALIDATE, anchor).is_err() {
        return refuse("target_unverified");
    }
    json!({"value": {
        "bundle_id": signer.bundle_id, "team_id": signer.team_id, "requirement": signer.requirement,
        "class": class, "path": url.to_path().map(|path| path.display().to_string())}})
}

fn resolve_target(tool: &str, arguments: &Value, instance: Option<&Value>, worker: bool) -> Value {
    let Some(class) = class(tool) else {
        return json!({"reason": "tool_not_allowed"});
    };
    let refuse = |reason: &str| json!({"reason": reason, "class": class});
    let anchor = ANCHOR;
    #[cfg(test)]
    let fixture_anchor = std::env::var_os("FIXTURE_NESTED_TARGET")
        .map(|_| format!("identifier \"{NESTED_FIXTURE_ID}\""));
    #[cfg(test)]
    let anchor = fixture_anchor.as_deref().unwrap_or(anchor);
    let anchor = SecRequirement::from_str(anchor).expect("valid anchor requirement");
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
        return resolve_launch(bundle, &urls, &anchor);
    }
    let Some(pid) = arguments["pid"]
        .as_i64()
        .filter(|pid| *pid > 1 && *pid <= i32::MAX as i64)
        .map(|pid| pid as i32)
    else {
        return refuse("target_unverified");
    };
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
    let verified = code.check_validity(Flags::STRICT_VALIDATE, &anchor).is_ok();
    let signer = signer(
        code.as_concrete_TypeRef() as _,
        verified.then_some((pid, &anchor)),
    );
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
    if worker
        && signer
            .bundle_id
            .eq_ignore_ascii_case(super::tabs::profile::BUNDLE)
        && !super::tabs::profile::owns(pid)
    {
        return refuse("target_mismatch");
    }
    let window = if matches!(
        tool,
        "list_windows" | "clipboard_status" | "clipboard_clear" | "clipboard_save" | "open_tab"
    ) {
        None
    } else {
        let Some(id) = arguments["window_id"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .filter(|id| *id > 0)
        else {
            return refuse("target_unverified");
        };
        Some(id)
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
    fn launch_ignores_only_empty_bundle_remnants() {
        use super::*;
        use std::{fs, os::unix::fs::PermissionsExt};

        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("Example.app");
        let macos = app.join("Contents/MacOS");
        fs::create_dir_all(&macos).unwrap();
        let leftover = CFURL::from_path(&app, true).unwrap();
        let calculator = CFURL::from_path("/System/Applications/Calculator.app", true).unwrap();
        let anchor = SecRequirement::from_str(ANCHOR).unwrap();
        let launch = |urls: &[CFURL]| {
            resolve_launch(
                "com.apple.calculator",
                &CFArray::from_CFTypes(urls),
                &anchor,
            )
        };
        let both = || launch(&[leftover.clone(), calculator.clone()]);

        assert_eq!(both()["value"]["bundle_id"], "com.apple.calculator");
        assert_eq!(
            launch(std::slice::from_ref(&leftover))["reason"],
            "target_mismatch"
        );
        assert_eq!(
            launch(&[calculator.clone(), calculator.clone()])["reason"],
            "target_mismatch"
        );

        fs::set_permissions(&macos, fs::Permissions::from_mode(0)).unwrap();
        let unreadable = both();
        fs::set_permissions(&macos, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(unreadable["reason"], "target_mismatch");

        let plist = app.join("Contents/Info.plist");
        fs::write(&plist, b"").unwrap();
        assert_eq!(both()["reason"], "target_mismatch");
        fs::remove_file(plist).unwrap();
        fs::write(macos.join("Example"), b"unsigned").unwrap();
        assert_eq!(both()["reason"], "target_mismatch");
        assert_eq!(launch(&[leftover])["reason"], "target_unverified");
    }

    #[test]
    fn only_visible_system_panels_count_as_dialogs() {
        use super::system_panel;

        let security = b"/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent";
        let notifications = b"/System/Library/CoreServices/UserNotificationCenter.app/Contents/MacOS/UserNotificationCenter";
        assert!(system_panel(security, 1000, 1., 320., 200.));
        assert!(system_panel(notifications, 8, 1., 260., 256.));
        assert!(!system_panel(b"/Other/SecurityAgent", 1000, 1., 320., 200.));
        assert!(!system_panel(notifications, 8, 0., 260., 256.));
        assert!(!system_panel(notifications, 8, 1., 4., 4.));
        assert!(!system_panel(notifications, 0, 1., 260., 256.));
    }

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
