// Build the private worker transport before enabling a host on this platform.
#![allow(dead_code)]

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
fn document(_: i32, _: u32) -> Option<String> {
    None
}

fn native(
    _: &serde_json::Value,
    _: i32,
    _: Option<u32>,
    _: Option<aim::Frame>,
    _: bool,
    _: bool,
) -> Option<serde_json::Value> {
    None
}
