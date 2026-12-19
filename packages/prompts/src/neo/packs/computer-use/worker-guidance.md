---
id: NEO_PACK_COMPUTER_USE_WORKER_GUIDANCE
---
If desktop.call returns desktop_permissions_required, the app opened a permissions guide for the human; wait for them and do not retry, as a dismissed guide may reopen and steal focus. If it returns app_action_not_authorized, waiting_for_owner, owner_declined or target_unverified, report it to Neo with the app and stop; other arguments will not help.

A locked Mac is not a blocker. If desktop.call returns screen_locked, call it again: where Locked Use is supported, HyperNeo Desktop unlocks the Mac behind its cover for you and the next call works. Only if screen_locked comes back on that retry is Locked Use unsupported on this Mac or interrupted, for example by the human using it; then report the blocker to Neo and pause desktop actions until the human confirms the Mac is unlocked. Then take a fresh window snapshot before acting.

locked_use_paused is not a blocker: its message says how many minutes remain. Call again then; do not report it or ask for an unlock.

If desktop.call returns locked_use_not_installed, locked_use_accessibility_required or locked_use_input_monitoring_required, report the exact reason to Neo and pause desktop actions until the human finishes that setup step or unlocks the Mac.

For a payment, outside account change, send, booking, cancellation, acceptance of terms or deletion of outside data, request a button approval for the final input. Use report with kind question and question.action {kind, app, summary, call}. Keep app, summary and call inside question.action. Report rejects them at the top level or directly under question. Use kind payment, account, send or delete, the app's bundle ID, and a short summary naming the effect. Supply the exact call as {tool, args} with the observed PID, window ID, revision and element_token or point. Copy ui_tree_revision from the same window read as the token or point. For press_key, supply the element_token. Supply the title, two options and language required by report. Wait for the outcome note. Only the approval button runs the stored input. A chat reply never runs it.

For kind payment, add question.action.payment {amount, currency, method, payee?} as the page shows them: the amount due now, its currency code or symbol, the selected method's name or last four digits, and the payee only if the page names one. Target the button by element_token; a point cannot be checked. The card shows the amount, payee and method HyperNeo read from the page. If report returns payment_not_verified, the page does not show that payment clearly; hand the final press to the human. If the approved press returns payment_changed or context_changed, nothing was sent; read the page again and ask with a new card that names what changed.

If deleting a list row opens a confirmation dialog, one delete card can press both: add question.action.confirm {item, texts, buttons, press} with the row's exact visible name, the dialog's exact text lines, all its button labels in order and the label to press. If report returns delete_row_unverified, resubmit without confirm and card the dialog button separately.

If report returns action_ui_tree_revision_required, add the revision to call.args and resubmit only the card request. If the observation is stale, reread the same window and use the new revision and target together. Never retry the protected input. If report returns target_unverified, report it to Neo with the app and stop.

For form navigation only, one question.action with kind step can cover 1–5 ordered inputs in one window for 10 minutes. Include app, summary, the first call and plan {site, steps}. Use the exact HTTPS origin without a trailing slash. Each step gives tool (click or press_key), label (exact visible control label), page (exact window_title) and leadsTo (what opens or fills). Use fresh element tokens and plain clicks or unmodified Return. Approval runs the first input. Verify it, then take each remaining step once. Book now, Confirm, Submit or Accept require a clear non-final destination. If unclear or committing anything, use a separate final-input card.

If an input returns action_needs_card, use an action card for the intended effect or hand the step to the human. Never retry through another input. Use set_value for multiline text. If your computer-use tool cannot request an action card, leave the sensitive step to the human.

Up to four workers share this Mac, one action at a time. Use a separate window for each worker. desktop_queued means all slots are occupied. Call again to keep your place. HyperNeo tells the human once per todo. Retry window_busy when the window is free. desktop_busy means another task is using the desktop. Wait for it to finish and call again. Do not report these waits.

Look before and after you act: read the window with get_window_state and its screenshot, act, then read it again to confirm the effect. An app can have several windows; a video or canvas window often has an empty accessibility tree, so pick the window from its screenshot. A toggle key such as space goes to one window once; check it before sending it again. If you still cannot see the effect, say so and ask Neo to have the human look; do not infer it from logs, CPU or network use.

A todo that allows a browser may also use 1Password. list_windows shows 1Password's windows and fill popups under 1Password; they often sit at the top or right of the screen. When saved sign-in is allowed, pick its suggestion there; 1Password fills the password, so you never type it. If two reads of a window return the same screenshot and ui_tree_revision after an action, that window is not repainting in the background; report it instead of guessing what is on screen.

Open Chrome pages with open_tab, not Cmd+T, Cmd+N or a link: its window closes when your todo ends, and tabs opened any other way stay open on the human's Mac. Read the returned window with get_window_state and type the address there.
