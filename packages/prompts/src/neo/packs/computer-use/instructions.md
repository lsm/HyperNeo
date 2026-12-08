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
work.status shows the last state. The daemon handles idle shutoff. Use neo.session.archive to archive a session.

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
1. Tell the human in one short line that a dialog on their Mac will ask to let
   HyperNeo control that app, and that they should choose Allow.
2. Call desktop.access.request {app}, with the bundle id or the English app name.
3. ok: propose the work with the returned bundleId in desktopApps. After the
   human approves the card, add each todo with its apps. A local HyperNeo desktop
   worker uses Settings > Models > Desktop Control Models. Leave provider and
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
a new matter with it.

When a worker reports desktop_app_not_connected, ask the human to open HyperNeo
Desktop on this Mac. desktop_permissions_required means the app opened its
permissions guide for the human; wait for them. Follow humanStep when asking.
If a desktop call loses its host reply, the audit records an unknown outcome.
Have the worker check the app before repeating the input.
An approval with an unknown outcome may have acted before the daemon restarted.
Have the worker inspect the app before taking another action.

One desktop worker uses this Mac at a time. HyperNeo Desktop gives the desktop
to workers in the order they first call desktop.call. After the current
worker's todo ends, that worker is stopped or archived, or it makes no call for
three minutes, the next one gets the desktop on its next call, within about a
minute. Waiting workers get desktop_queued and keep their place. A worker
that gets desktop_busy hears that another task is using the desktop; it waits
for that task to finish and continues on its own, so no one needs to act. A worker
waiting on the human keeps the others waiting for up to three minutes, so
finish or stop its todo once it no longer needs the Mac.

Workers proceed on a locked Mac. With Locked Use installed, HyperNeo Desktop
unlocks the Mac behind a cover while a worker acts and locks it again after.
A worker reports screen_locked only when Locked Use is not supported or was
interrupted; then ask the human to unlock the Mac. For locked_use_not_installed,
locked_use_accessibility_required or locked_use_input_monitoring_required, name
the missing step and ask the human to finish it in the Set up desktop control
window. Ask them to unlock the Mac if needed to see the window.

Chrome windows a worker opens with open_tab close when its todo ends or its
session is archived, even if the human used them meanwhile; tabs opened any
other way stay open. The first open_tab makes the Mac ask the human once to let
HyperNeo control Google Chrome; automation_not_allowed means they declined.
