# Desktop host options

Create an empty marker in the desktop subdirectory of the application data directory.
Remove it to restore the default. The host checks markers during dispatch. The daemon
checks approved retries before waiting and refreshes ordering advice once per second.

| Marker | Default | What the marker changes |
| --- | --- | --- |
| click-focus.on | Off | Focus a field instead of sending a plain left click. |
| click-token.on | Off | Replace a direct coordinate hit on a button or link with its accessibility press. |
| click-nearby.on | Off | Press a nearby control after a miss within 24 screen points. Independent of direct hits. |
| foreground-retry.off | On | Stop automatic foreground retries. Explicit window raises still require an idle user. |
| raise-hidden.off | On | Read hidden windows without automatically raising them. |
| safari-widen.off | On | Leave the default Safari element limit to the driver. |
| safari-trim.off | On | Keep Safari toolbar and menu rows in window reads and action feedback. |
| shared-field-read.off | On | Check each field separately even when one complete read could verify them all. |
| revision-refresh.off | On | Refuse revision changes even when the visible view or approved target still matches. |
| approved-retry.off | On | Return the first unsent refusal for an approved click or key. |
| window-wait.off | On | Return a busy window immediately. |
| window-order.off | On | Omit same-window scheduling advice. |

The host reports a click substitution in `structuredContent.host_click` and a
foreground retry in `host_foreground_retry`. A retry records an attempt, not success.
A background focus miss may escalate only for host-injected focus with an explicit
miss. A bare error code or uncertain effect cannot trigger this path.

Native menus still bind clicks to verified menu items. App scope, exclusive leases,
secure fields, clipboard protection, approval checks, current window identity,
visibility and user activity remain mandatory. A screenshot never grants permission
to target another window. Host-only delivery instructions and unavailable tools are
filtered from replies. These markers do not change the driver's own behavior.
