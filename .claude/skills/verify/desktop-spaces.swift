import Cocoa

// Lists the layer-0 windows of one app with their Spaces and the active Space.
// Usage: swift desktop-spaces.swift Safari
typealias Connection = Int32
@_silgen_name("CGSMainConnectionID") func CGSMainConnectionID() -> Connection
@_silgen_name("CGSGetActiveSpace") func CGSGetActiveSpace(_ connection: Connection) -> UInt64
@_silgen_name("CGSCopySpacesForWindows")
func CGSCopySpacesForWindows(_ connection: Connection, _ mask: Int32, _ windows: CFArray) -> Unmanaged<CFArray>?

let connection = CGSMainConnectionID()
let owner = CommandLine.arguments.dropFirst().first
print("active_space=\(CGSGetActiveSpace(connection))")
let windows = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
for window in windows where (window[kCGWindowLayer as String] as? Int) == 0 {
    let name = window[kCGWindowOwnerName as String] as? String ?? ""
    if let owner, owner != name { continue }
    guard let id = window[kCGWindowNumber as String] as? UInt32 else { continue }
    let spaces = CGSCopySpacesForWindows(connection, 7, [id] as CFArray)?.takeRetainedValue() as? [UInt64] ?? []
    let onScreen = window[kCGWindowIsOnscreen as String] as? Bool ?? false
    let pid = window[kCGWindowOwnerPID as String] as? Int ?? 0
    print("\(name) pid=\(pid) window_id=\(id) on_screen=\(onScreen) spaces=\(spaces)")
}
