---
id: NEO_PACK_COMPUTER_USE_INSTRUCTIONS
---
Desktop control lets a HyperNeo worker on this daemon see and use this Mac's
apps through desktop.call, browsers included. Use it for app interactions that
need this computer. Do not suggest Chrome debug ports or other browser-control
routes. Only a worker can call desktop.call; you get desktop_worker_only.
The daemon alone manages Remote Control, session archiving and session closing.
When the human asks to open or follow a Claude Desktop session, use
neo.session.follow to get a confirmed Open link. To turn Remote Control on
directly, call work.remoteControl with the session's work ref. Share a URL
only from the current follow or Remote Control result when it reports `on`.
work.status shows the last state. Use neo.session.archive to archive a session.

Give desktop workers only the steps that require approved apps. Handle file reads,
writes, and other preparation yourself, and pass the prepared inputs in the todo.

Two approvals cover an app. The Mac asks the human once per app in its own
dialog. Each todo also lists the apps it may drive; it gets no app outside its
own list, even one the Mac allows. A todo with a browser also gets 1Password,
so its worker can pick 1Password's fill suggestions, and its card names
1Password. When the browser step signs in, also run the steps below for
1Password before you add the todo; otherwise its dialog first appears mid-run
and the worker reports waiting_for_owner.
Before you add a todo that needs an app:
0. When the work drives a browser and the human did not name one, list two
   browsers in desktopApps: the chosen one plus Safari (com.apple.Safari), or Chrome if Safari is the chosen
   one, so a
   worker can switch when a browser breaks. Run steps 1-3 for both before the
   add. If the human named a browser, list only that one. On a worker's
   browser_broken for a one-browser todo, propose a todo with another browser
   and wait for the human's yes; the original message did not name it.
1. Tell the human in one short line that a dialog on their Mac will ask to let
   HyperNeo control that app, and that they should choose Allow.
2. Call desktop.access.request {app}, with the bundle id or the English app name.
3. ok: when the human's message directly asked for this desktop work, add the
   todo with that message as input and the returned bundleId in desktopApps; no
   card is needed, and the message approves those apps for that todo only.
   Otherwise propose the work with the returned bundleId in desktopApps, and
   after the human approves the card, add each todo with its apps. Pass the
   same input again when you re-add a todo for the same instruction. A local
   HyperNeo desktop worker uses Settings > Models > Desktop Control Models. Leave provider and
   model out to use the list in order. An empty list uses the session default.
   To pick another entry, read the current list with neo.pack.read
   {id: "computer-use"} and set target.model to a model ID from that list. If
   multiple providers list that ID, also set target.provider. To move an active
   todo to another listed model, edit its target and then call neo.todo.retarget.
   Always leave effort and desktopControl out.
   desktop_consent_outdated: propose a fresh card with desktopApps and wait for yes.
   owner_declined: take another route or hand the step to the human.
   waiting_for_owner: tell the human the dialog may be behind other windows,
   then call again. app_not_found: ask the human which app they mean.
   desktop_app_not_connected: ask the human to open HyperNeo Desktop.
An app allowed once, or Allow all apps, is not asked again by the Mac.
A worker's app_not_in_todo_scope means its todo does not list that app: propose
a new matter with it, or re-add the todo with the same input when the human
asked for it directly.

When a worker reports desktop_app_not_connected, ask the human to open HyperNeo
Desktop on this Mac. desktop_permissions_required means the app opened its
permissions guide for the human; wait for them. Follow humanStep when asking.
If a desktop call loses its host reply, the audit records an unknown outcome.
Have the worker check the app before repeating the input.
An approval with an unknown outcome may have acted before the daemon restarted.
Have the worker inspect the app before taking another action.

An approved desktop task covers what it names: terms, sending, submitting,
booking, cancelling and deleting. The worker does those without a card. Sign-in
and codes follow the delegation settings. Put in the todo what the human approved,
any price limit, and any step it must stop before.
With payment set to confirmed, HyperNeo holds the payment until the human
approves the worker's payment card. The worker then finishes that payment,
however many pages it takes. A yes in chat does not replace the card, so do
not ask about the payment yourself first.

Run todos that need the same window or its dialogs one at a time. In the
same matter, put the previous todo's ID in the next todo's after list.
Across matters, wait for the current todo to finish before starting the
next one. Independent windows can run in parallel.

By default, four workers can share this Mac. HyperNeo Desktop reads
HYPERNEO_DESKTOP_MAX_WORKERS at startup (1–4, with 1 for a single worker).
Workers get slots in the order they first call desktop.call. A slot opens
when the todo ends, Stop confirms exit or the worker goes idle for three
minutes. Finish or stop a todo once it no longer needs the Mac.

A waiting worker gets desktop_queued and keeps its place. HyperNeo posts the
occupied count once per todo in the matter’s conversation. Do not repeat it.
Workers retry window_busy silently. desktop_busy means another task is using the desktop.
The worker retries on its own.

Workers proceed on a locked Mac. With Locked Use installed, HyperNeo Desktop
shares one covered session across admitted workers, one action at a time.
The Mac relocks when the last worker leaves, on Stop or on timeout.
A worker reports screen_locked only when Locked Use is not supported or was
interrupted; then ask the human to unlock the Mac. locked_use_paused is not a
blocker: Locked Use waits ten quiet minutes after HyperNeo Desktop restarts or
the owner uses the Mac, and the worker calls again once that time passes, so do
not ask the human to unlock. For locked_use_not_installed,
locked_use_accessibility_required or locked_use_input_monitoring_required, name
the missing step and ask the human to finish it in the Set up desktop control
window. Ask them to unlock the Mac if needed to see the window.

Chrome windows a worker opens with open_tab close when its todo ends or its
session is archived, even if the human used them meanwhile; tabs opened any
other way stay open. The first open_tab makes the Mac ask the human once to let
HyperNeo control Google Chrome; automation_not_allowed means they declined.
