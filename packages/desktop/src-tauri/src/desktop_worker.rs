#![allow(dead_code)]

#[cfg(any(windows, target_os = "linux"))]
#[path = "desktop_control.rs"]
mod control;
#[cfg(any(windows, target_os = "linux"))]
pub use control::Control;

#[path = "desktop_aim.rs"]
mod aim;
#[path = "desktop_commitment.rs"]
mod commitment;
#[path = "desktop_driver_channel.rs"]
mod channel;
#[path = "desktop_host.rs"]
mod host;
#[path = "desktop_action_guard.rs"]
mod action_guard;

// Missing platform evidence must never confirm a step, default button or point.
fn focused_secure(_: &serde_json::Value) -> Option<bool> {
    None
}

fn document(_: i32, _: u32) -> Option<String> {
    None
}

fn native(
    _: &serde_json::Value,
    _: i32,
    _: Option<u32>,
    _: Option<aim::Frame>,
    _: bool,
) -> Option<serde_json::Value> {
    None
}
