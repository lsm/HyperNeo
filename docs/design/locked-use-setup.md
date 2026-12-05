# Locked Use setup in one window

Status: proposal, 2026-12-05. Design only. Paths without a prefix are under `packages/desktop/`.

## Problem

Desktop control on a locked Mac needs five things from the owner: two privacy toggles for HyperNeo, one admin password to install the unlock plugin, and two privacy toggles for the guardian app "HyperNeo Locked Use". Today only the first two are asked for, and only when a worker makes its first desktop call (`permissions_page::ready_or_show`, called from the dispatch path in `src-tauri/src/desktop_drivers.rs`). The plugin is installed only from the menu-bar item **Install Locked Use…** (`src-tauri/src/locked_use_install.rs`). Nothing asks for the guardian's Accessibility or Input Monitoring; the guardian only checks them and quits (`locked-use/guardian.m`, `main`).

When a part is missing, the guardian prints its real reason (`ended not_installed`, `accessibility_required`, `input_monitoring_required`), Desktop only logs it, and the worker gets `screen_locked`. The Mac is locked then, so nobody can fix it.

## Goal

On first open, Desktop shows one setup window. It asks, in this order:

1. Accessibility for HyperNeo.
2. Screen Recording for HyperNeo.
3. The admin password to install the Locked Use unlock plugin.
4. Accessibility for HyperNeo Locked Use.
5. Input Monitoring for HyperNeo Locked Use.

Each step has one button that opens the right settings pane or system prompt, and a check mark that turns on by itself when the part is in place. Steps 3–5 can be skipped: desktop control still works while the Mac is unlocked. When a locked-Mac call fails, the worker gets the missing part's name, not `screen_locked`.

## Unchanged

The plugin, its authorization rule, `install.sh`, the admin prompt text and the unlock boundary stay as they are. The plugin keeps trusting only the guardian identity `io.hyperneo.locked-use` (`locked-use/plugin.c`). The guardian stays a separate app; merging it into HyperNeo would widen what the plugin trusts. Lock, cover, owner-input and suppression behavior stay as in [Locked Use incident race](locked-use-unlock-safety.md).

## Design

### When the window opens

The existing `permissions` window (`src-tauri/loading/permissions.html`) becomes the setup window. Desktop opens it at launch when all of these hold:

- The setup has not been closed before. Closing the window records `lockedUseSetupSeen: true` in Desktop's existing `settings.json` (`DesktopSettingsFile` in `src-tauri/src/lib.rs`).
- At least one of the five parts is missing.

The menu-bar item **Install Locked Use…** becomes **Set up desktop control…** and always opens the window. **Remove Locked Use…** stays as a separate item when the plugin is installed. The first-call trigger in the dispatch path stays, so a worker that needs HyperNeo's own toggles still shows the window.

### Status, from the guardian

One Tauri command, `locked_use_setup_status`, returns the five booleans. Desktop reads the first two itself (`desktop_permissions::desktop_permission_status`). For the other three it runs the guardian once with a new argument, `--status`. In that mode the guardian:

- Still refuses an owner that is not HyperNeo (`ownerIsHyperNeo`), as today.
- Prints one line, `status installed=0|1 ax=0|1 input=0|1`, using the same `pluginInstalled()`, `AXIsProcessTrusted()` and `CGPreflightListenEventAccess()` checks it runs before covering, and exits 0.
- Never covers, unlocks, locks or opens the socket the plugin talks to. It does not require a locked screen.

The guardian's own checks are used because only the guardian's process can read its own privacy grants, and `pluginInstalled()` checks the rule, not just the file that `locked_use_install::installed()` checks. The page polls the command every two seconds while visible.

### Buttons

- Steps 1–2 keep today's `open_desktop_permission_settings` behavior: system prompt, then the settings pane, then the settings hint.
- Step 3 calls the existing `locked_use_install::toggle` installer. A cancelled admin prompt leaves the step unchecked with its button live.
- Steps 4–5 run the guardian with `--request accessibility` or `--request input`. That calls `AXIsProcessTrustedWithOptions` with the prompt option or `CGRequestListenEventAccess`, then exits. Desktop then opens the Accessibility or Input Monitoring pane (`Privacy_Accessibility`, `Privacy_ListenEvent`), so the owner sees the **HyperNeo Locked Use** row. Steps 4–5 are enabled only after step 3 is checked.

A step whose part is already in place shows its check mark and no button. When all five are checked, the page says desktop control is ready and offers Close.

### Real reasons for workers

`locked_use.rs` already reads each guardian line. When the guardian ends before covering with one or more of `not_installed`, `accessibility_required` or `input_monitoring_required`, `gate` returns that list instead of `false`. The dispatch path in `desktop_drivers.rs` then refuses with:

- `locked_use_not_installed` when the plugin is missing.
- `locked_use_permissions_required` when only the guardian's grants are missing.

Every other refusal, including owner-input suppression and `not_locked`, stays `screen_locked`. Neo and workers treat the two new reasons as a human step: "finish Locked Use setup in HyperNeo Desktop", reported once instead of retried.

## Size

About 150–250 production lines in two PRs: (1) guardian `--status`/`--request`, the Tauri command, page steps and first-open rule; (2) the refusal mapping in `locked_use.rs` and `desktop_drivers.rs`, plus the reason text Neo shows.

## Acceptance tests

Unit, no root and no lock:

1. With a fake guardian printing `status installed=1 ax=0 input=1`, `locked_use_setup_status` reports plugin set, Accessibility missing and Input Monitoring set.
2. With a fake guardian that prints `ended not_installed` and exits 2, a locked dispatch refuses with `locked_use_not_installed`; with `ended accessibility_required input_monitoring_required`, it refuses with `locked_use_permissions_required`; with `ended not_locked`, the result is unchanged.
3. The first-open rule shows the window only when `lockedUseSetupSeen` is unset and a part is missing.
4. `check-guardian.sh` covers `--status` and `--request`: neither covers the screen, opens the socket or changes the lock state, and both refuse a non-HyperNeo parent.

Attended, signed release build on a test account with all five parts missing:

5. First open shows the setup window with five unchecked steps in the order above. No step is checked before it is granted.
6. Each button opens the right prompt or pane; granting it turns its check mark on within a few seconds without reopening the window. Screen Recording may ask to quit and reopen; after reopening, the window shows steps 1–2 checked.
7. Step 3 shows the admin prompt "HyperNeo wants to change who can unlock this Mac."; cancelling leaves it unchecked; entering the password checks it.
8. Steps 4–5 show **HyperNeo Locked Use** in the Accessibility and Input Monitoring panes; granting them checks the steps.
9. Closing and relaunching does not reopen the window; **Set up desktop control…** does, with all five checks.
10. With step 5 revoked, lock the Mac and make a worker desktop call: it refuses with `locked_use_permissions_required` and Neo names Locked Use setup. Restore it: the next locked call works behind the cover and relocks, as in the existing Locked Use journey.
11. With the plugin removed through **Remove Locked Use…**, the locked call refuses with `locked_use_not_installed`.

The implementing PRs update the `desktop-permissions` and `locked-use-plugin` verify journeys, whose "no window at startup" check this design replaces.
