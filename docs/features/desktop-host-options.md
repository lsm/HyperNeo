# Desktop host options

Create an empty marker in the desktop subdirectory of the application data directory.
Remove it to restore the default. The host checks markers during dispatch. The daemon
checks approved retries before waiting and refreshes ordering advice once per second.

| Marker | Default | What the marker changes |
| --- | --- | --- |
| foreground-retry.off | On | Stop automatic foreground retries. Explicit window raises still require an idle user. |
| raise-hidden.on | Off | Raise a fully hidden window before reading while the user is idle. |
| shared-field-read.off | On | Check each field separately even when one complete read could verify them all. |
| revision-refresh.off | On | Refuse revision changes even when the visible view or approved target still matches. |
| approved-retry.off | On | Return the first unsent refusal for an approved click or key. |
| window-wait.off | On | Return a busy window immediately. |
| window-order.off | On | Omit same-window scheduling advice. |

Before approval, fields and custom surfaces keep their coordinates. A direct hit
on a button or link uses the checked token to prevent a replacement control from
receiving the click. A missing identity blocks the hit. A detected near miss
requires approval or is refused. The host never redirects it to a nearby control.
An approved coordinate click skips control matching and uses the original point.
Safari pixel clicks outside the confirmed front window require the same idle
and window checks as other foreground attempts. Window reads keep the driver's element
limit and toolbar rows. The host reports `checked_control` or `menu_item` in `structuredContent.host_click`
and automatic foreground attempts in `host_foreground_retry`. A bare error code
or an uncertain effect cannot trigger an automatic retry.

Native menus still bind clicks to verified menu items. App scope, exclusive leases,
secure fields, clipboard protection, approval checks, current window identity,
visibility and user activity remain mandatory. A screenshot never grants permission
to target another window. Host-only delivery instructions and unavailable tools are
filtered from replies. These markers do not change the driver's own behavior.
