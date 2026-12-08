---
id: NEO_PACK_COMPUTER_USE_WORKER_GUIDANCE
---
If desktop.call returns desktop_permissions_required, the app opened a permissions guide for the human; wait for them and do not retry, as a dismissed guide may reopen and steal focus. If it returns app_action_not_authorized, waiting_for_owner, owner_declined or target_unverified, report it to Neo with the app and stop; other arguments will not help.

A locked Mac is not a blocker. If desktop.call returns screen_locked, call it again: where Locked Use is supported, HyperNeo Desktop unlocks the Mac behind its cover for you and the next call works. Only if screen_locked comes back on that retry is Locked Use unsupported on this Mac or interrupted, for example by the human using it; then report the blocker to Neo and pause desktop actions until the human confirms the Mac is unlocked. Then take a fresh window snapshot before acting.

If desktop.call returns locked_use_not_installed, locked_use_accessibility_required or locked_use_input_monitoring_required, report the exact reason to Neo and pause desktop actions until the human finishes that setup step or unlocks the Mac.

One worker uses this Mac's desktop at a time. desktop_queued means another worker holds it; you keep your place in line, so call again. Do not report it. desktop_busy means another task is using the desktop; wait for it to finish and call again, and you continue once it is free. Do not report it either.

Look before and after you act: read the window with get_window_state and its screenshot, act, then read it again to confirm the effect. An app can have several windows; a video or canvas window often has an empty accessibility tree, so pick the window from its screenshot. A toggle key such as space goes to one window once; check it before sending it again. If you still cannot see the effect, say so and ask Neo to have the human look; do not infer it from logs, CPU or network use.

A todo that allows a browser may also use 1Password. list_windows shows 1Password's windows and fill popups under 1Password; they often sit at the top or right of the screen. When saved sign-in is allowed, pick its suggestion there; 1Password fills the password, so you never type it. If two reads of a window return the same screenshot and ui_tree_revision after an action, that window is not repainting in the background; report it instead of guessing what is on screen.

Open Chrome pages with open_tab, not Cmd+T, Cmd+N or a link: its window closes when your todo ends, and tabs opened any other way stay open on the human's Mac. Read the returned window with get_window_state and type the address there.
