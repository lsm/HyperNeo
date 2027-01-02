# Changelog

All notable changes to HyperNeo will be documented in this file.

## [Unreleased]

## [0.82.2] - 2027-01-02

### Workers and sessions
- A Claude Desktop worker that refuses its first task message is kept on record, so it can be archived (#15435).
- Worker checkouts no longer gain an empty settings file (#15421), and archived checkouts with older Claude Desktop settings are cleaned up (#15425).

### Performance
- Automatic context updates use summaries, so slow token counting no longer holds up the chat (#15423).

## [0.82.1] - 2027-01-01

### Desktop and sessions
- Desktop workers no longer see windows that were closed (#15417).
- Neo recovers in the same tab after a daemon restart (#15407).
- Open on a Claude permission card works in the desktop app (#15406).
- Replies to queued Codex Desktop messages are recognized (#15411).

### Performance
- Saving a draft reads only the session metadata (#15409). Idle sweep readers release memory sooner (#15413).

## [0.82.0] - 2027-01-01

### API compatibility
- Breaking change: `neo.question.ask` requires tappable options for new questions. Use plain chat for open-ended questions. Existing reply cards still accept answers (#15398).
- An unverifiable `desktop.call` result can now include `bundle_id`.

### Desktop and sessions
- Saving settings or updating a session preserves disabled skills (#15309, #15343).
- Payment questions stay open until answered or withdrawn (#15396).
- Codex detects a private server after login (#15400).

### Performance
- Idle database and SDK readers release memory sooner (#15291, #15301). Reading archived chats no longer starts session runtimes (#15348).
- Apple Silicon builds precompile JavaScript to reduce startup work (#15365).
- Folder checks and transcript edits run off the daemon event loop to keep other requests responsive (#15352, #15359).

## [0.81.2] - 2026-12-31

### Desktop
- A click behind another window brings that window forward instead of being refused (#15261), and a worker can ask for that itself (#15263).
- Ordinary reads and clicks are no longer refused when another task holds the window, two controls are close together or the page has just changed (#15263).
- On a locked Mac, desktop work starts at once when nobody has touched it for a minute, and resumes one minute after someone did, instead of ten (#15263).
- Links and buttons far down a long page can be found and clicked (#15270, #15274), and keyboard shortcuts work there too (#15276).
- A window behind another one can be scrolled without a scroll point (#15272).
- The page is read fewer times before a click, so clicks on long pages are faster (#15278).

### Workers
- Reclaim more space from finished work: archived worktrees, npm installations and busy outputs (#15236, #15238, #15239, #15244, #15245).
- Keep source archives that are still needed to check an installation (#15240, #15241).
- Keep cleanup out of personal and private folders (#15237, #15246, #15253, #15254).
- Put temporary files in the job's own scratch folder (#15251).
- Explain why a checkout was kept, and verify its identity before releasing it (#15250, #15268).

### Codex
- The Codex app can open conversations that HyperNeo watches (#15265).
- Skip folders with only archived conversations during cleanup checks (#15257).

### Performance
- Release the search model's memory and its workers when they are idle (#15248, #15267).
- Look for client programs without blocking the daemon (#15243).
- Limit how many Codex transcripts are read at once (#15259).

## [0.81.1] - 2026-12-30

### Desktop
- When nobody is using the computer, a key press brings its window forward first, so password menus stay open for the arrow keys and Return (#15210).
- While someone is using the computer, a key that would close a background menu is refused with the reason (#15210).
- Bringing a window forward no longer reports a failure when only its own menu covers it (#15210).

### Neo
- Finish compaction on another configured provider when the current one has used its monthly quota (#15202).

### Workers
- Reclaim finished workers' folders while keeping their unsaved edits recoverable (#15214, #15226, #15229, #15231).
- Continue cleanup after a restart, a damaged progress file or a stalled folder (#15198, #15212, #15216, #15219, #15220, #15223).
- Release older workers still attached to finished todos (#15222).

### Performance
- Report relay and daemon delays separately when a phone reconnects (#15207).

## [0.81.0] - 2026-12-29

### Desktop
- Workers carry out an approved task themselves; sending, submitting, cancelling and deleting no longer stop for a separate card (#15172).
- With payments set to ask first, a payment waits until its card is approved. One yes covers the later payment pages of that task, and a no keeps it stopped (#15176).
- Field clicks keep their exact position, and apps whose nested programs own the window can be verified (#15156, #15169).
- See why a click could not be verified and why Chrome could not open a tab (#15161, #15144).

### Workers
- Check free disk space before large operations, and keep native build output in the worker's own folder (#15154, #15138, #15152).
- Reclaim build output and caches left by finished workers (#15136, #15140, #15146, #15189).

### Performance
- Keep the daemon responsive while listing, starting and cleaning up work (#15170, #15184, #15178, #15190).
- Keep Codex, Copilot and Claude reads off the event loop (#15159, #15164, #15186, #15182).

## [0.80.0] - 2026-12-27

### Neo
- Choose Neo's model and manage AI provider setup from the drawer (#15013, #14988, #15011).
- Cancel a Neo card without answering it (#15047).
- Play saved audio and video in replies (#14946).

### Desktop
- Set which workers can share a window and see when the current worker finishes (#15051, #15022).
- See why a modal panel blocks a click (#15113).
- Choose an accent color on web and desktop (#14983).

### Performance
- Keep the daemon responsive while inspecting and cleaning up worktrees (#14997, #15130).
- Reclaim idle build output and apply checkout exclusions to idle workers (#15115, #15129).

## [0.79.0] - 2026-12-25

### Desktop
- Form filling works with calendars made of day buttons and time boxes that open lists of hours, minutes and AM/PM (#14770).
- A waiting desktop worker no longer restarts itself in a loop (#14766).

### Neo
- Settings open from the Neo drawer, and the settings page leads back to Neo (#14767).

## [0.78.0] - 2026-12-24

### Desktop
- One yes to use the desktop covers the whole task. A worker asks again only right before a payment, a message, a delete or an account change; opening pages, typing addresses and ordinary clicks no longer ask (#14705).
- A press is refused, not guessed, when the window could not be read (#14705).

### Sessions
- A worker session opens from any device, also while its background command runs (#14663).
- Changing provider on a long transcript no longer freezes the daemon (#14677).

### Speed
- On macOS the daemon's main thread gets priority over builds (#14690).
- Connecting over Relay takes up to four fewer round trips (#14688).

### Fixes
- GitHub webhooks reach the daemon through the web UI servers (#14698).

### Storage
- Migrations 13–227 are deleted; every supported database is already past them (#14682).

## [0.77.0] - 2026-12-24

### Remote access
- Phones can pair and connect over Relay with the released programs. Earlier releases left out two files the Relay handshake needs, so pairing never finished (#14679).
- A pairing QR carries the Tailscale address only when that address leads back to the same computer (#14679).
- A failed Relay pairing is written to the log (#14679).
- Google can be connected from a paired phone (#14665).

### Desktop
- Approving a site covers its whole domain; an approved payment still covers only its own address (#14612).
- A worker can open an address in the browser without a payment card (#14643).
- The macOS driver moves to 0.84.1-2 (#14657).

### Speed
- Git, gh, driver checks and worker programs start off the main thread, so a slow start no longer freezes the daemon (#14622, #14624, #14626, #14628, #14630, #14632, #14635, #14638, #14641, #14645).
- Linked Claude sessions open without searching every app, and folder searches no longer rescan every Claude session (#14653, #14649).
- The live Claude session read and helper transcripts no longer hold up the main thread (#14616, #14620).

### Fixes
- Listing Anthropic models no longer sends model turns (#14636).
- Neo no longer asks for follow-up work that already happened (#14642).
- Turning the GitHub source off works without Space (#14681).
- Scheduled task workers start in the shared home (#14656).
- The daemon's copied login token stays out of the programs it starts (#14669).
- Forwarded thinking effort matches the session's thinking budget (#14678).

## [0.76.0] - 2026-12-24

### Remote access
- Phones pair, connect and get reply notices over Relay v1, and the public relay is the default, so no address or client ID has to be set (#14514, #14519).
- `hyperneo remote login` registers the computer as part of signing in (#14535).
- A phone keeps its Relay session when one request has no answer (#14540).
- A phone that asks a computer without Relay for access is told so (#14529).
- Relay connection changes are kept in the production log (#14547).
- Settings has a Remote access section with one Turn on button (#14587).
- A phone that is cancelled or denied while pairing no longer keeps a place in the device limit (#14603).

### Goals
- A matter can hold a result to reach and keeps working toward it, one step at a time. Each step is chosen in its own fresh Neo session, with the results of the earlier steps (#14516, #14524, #14538, #14555).
- The Goals tab lists these matters, and a goal with a stuck step shows in the Inbox (#14526, #14557, #14561).
- The previous goal system is removed (#14536, #14545, #14549).

### Scheduled
- Reminders and scheduled tasks are created in one step. To change one, end it and create a new one (#14528).
- A worker can make its own todo wait for a set time (#14553).
- Schedules that message a conversation and worker self-wake schedules are removed; `hyperneo wake` is gone (#14559, #14568).
- Reminders are delivered at every due time, and schedules whose target is gone now end (#14532, #14542).
- A schedule can repeat every few minutes or hours, and Neo can create and manage every kind of schedule (#14595, #14594).
- A paired relay can see which reminders came due (#14599).

### Neo, desktop and fixes
- Neo says a short line before working when you are listening (#14548).
- A worker's stated effect reaches the desktop host, and control labels stay out of the desktop call audit (#14571, #14570).
- A worker's own changes no longer make its revision look stale (#14576).
- Log evidence writes no longer freeze task creation (#14522).
- A desktop worker can click a password manager's popup on an approved page (#14591).
- A desktop worker can look around any site. Typing, submitting and signing in still need a listed site (#14597).
- A window state returned with an input is accepted, so the next input is not refused as stale (#14590).
- Automatic model routing can save a thinking effort preference (#14583).
- Open takes a Claude chat, including one on a paired machine, to Claude Desktop from a desktop and to its claude.ai page from a phone (#14601, #14607).

## [0.75.0] - 2026-12-23

### Desktop
- The macOS driver moves to 0.84.1 (#14511).
- A click at a point in an unnamed text view is sent instead of refused (#14503).
- An expired approval now says it expired rather than blaming a page change (#14501).

### Scheduled
- Scheduled is limited to reminders and Todos, with a simpler list and details (#14496, #14499, #14506).

### Devices, delivery and fixes
- Relay v1 pairs are saved and phone sessions run on the Relay SDK (#14490).
- Queued follow-ups to a busy worker are delivered seconds apart, not a minute apart (#14494).
- A staged worker question survives the end of its turn (#14497).
- A periodic delivery check no longer reads the database on the main thread (#14507).

## [0.74.0] - 2026-12-22

### Desktop
- The macOS driver returns smaller window reads: the control tree is sent once, and text-only reads skip the screenshot. Element ids and window versions are unchanged (#14488).
- The first app consent prompt defaults to all non-sensitive apps, and the setup window can revoke all app access (#14472).

### Scheduled
- Scheduled tasks run in fresh conversations and report according to the chosen policy (#14476).
- Reminder controls are simpler: one-time reminders save without a second confirmation (#14458).

### Settings and devices
- Settings is one flat menu of single pages, with models and entries edited in place (#14470).
- Neo model lists can drop entries while a saved model is gone (#14479).
- Paired devices can discover the configured HTTPS origin (#14480).
- The daemon can open a Relay v1 endpoint; the current phone link is unchanged (#14483).

### Codex and Space
- Neo is told a queued Codex send is waiting, not failed (#14237).
- Space repositories, workflow, agent and message delivery files move into the Space package (#14474, #14468, #14464, #14460).

## [0.73.0] - 2026-12-22

### Reminders
- Preview, save, edit and end direct reminders from Scheduled or their owning conversation. Ending a reminder keeps its history (#14439, #14432, #14422, #14410, #14398, #14378, #14363, #14358).
- Run history shows missed runs, and Scheduled summaries agree with run details. Delayed calendar and interval reminders use the latest due occurrence, and direct reminders run once per local clock time (#14429, #14413, #14388, #14386, #14379).

### Goals
- Preview a goal from a conversation or an open matter, edit the preview, and start it in a new matter. Open the linked goal from Inbox and inspect the step reports behind a reading (#14409, #14404, #14387, #14380, #14374, #14370, #14361, #14351).
- Goal creation and planning retain the confirmed outcome and limits. Matter approval and the current goal approval are checked before a worker claims work (#14419, #14412, #14392, #14369).
- Pausing a goal stops queued work before it reaches a worker, and stopping a goal withdraws queued planning rounds. Pausing a schedule preserves claimed runs; resuming scheduled work is atomic (#14424, #14403, #14420, #14364).

### Desktop
- Native form planning uses the active macOS driver. An explicitly enabled reversible form can offer scoped hints for empty fields after an approved observation; hints do not enter input automatically (#14402, #14396, #14421).
- Signed macOS packages include the published Sprint driver and its notices (#14415, #14391).
- Archive wakes a stopped Desktop starter and reports when it cannot recover (#14427).

### Workers and Space
- A Codex compaction turn retains the preceding turn's todo, so its completion receipt reaches that todo (#14417).
- Task implementation files move into the Space package (#14438, #14434).

## [0.72.0] - 2026-12-21

### Phone and Relay
- Sign in to Relay from the desktop or a headless server. HTTPS pairing enrolls the phone so it can receive Neo replies and session media away from the local network (#14202, #14215, #14219, #14159, #14172).
- Pairing can recover a lost authorization reply. Address-only QR codes now offer manual pairing (#14229, #14184).

### Reminders and goals
- The Scheduled tab shows reminders delegated from the conversation. Run history groups retries under the original reminder period, and the web app asks before resuming overdue reminders (#14178, #14213, #14231).
- Goal state includes the next action and the latest reading (#14241).

### Desktop and providers
- Approve a whole desktop task or review individual actions. Payment cards show the details checked before the final click (#14080, #14033).
- Provider pages show usage and balances. Choose whether extra credits count for each provider (#14020, #14205).

### API compatibility
- Compared with v0.71.0, the report lists 9 breaking, 7 risky and 104 safe changes. The pinned phone inventory covers 3 breaking, 1 risky and 3 safe operations.
- Each step in `message.send` now requires `workKind`. The question variants returned by `neo.question.answer`, `neo.question.hold` and `neo.question.retire` changed. Clients reading `neo.matter.read` should handle the new `unclear` action kind.
- `neo.model.rank` drops the inputs `estimate`, `plan` and `producesFollowUp` and the result fields `rule` and `size`.

## [0.71.0] - 2026-12-19

### Desktop
- Pages keep drawing under the Locked Use cover, so the screen no longer goes blank while a worker holds the desktop (#13998).
- An unused approval is kept for clicks and keys. A desktop card closes when its page path changes or its inputs change, and approved inputs are compared by what the card showed (#13977, #13982, #13984, #13991).
- The bundled computer-use driver now reports web page paths in window reads, so the card's page-path check takes effect (#14004).

### Providers and Settings
- Settings lists each provider with its state. You add a provider by picking it and then connecting, each provider opens on its own page, and connection settings sit in aligned rows (#13946, #13951, #13972, #13993, #13997).
- The sign-in dialog says one thing at a time, and a custom server asks for its address and models first (#13953, #13955).
- Command Code is a new provider (#13943).
- Usage and balances are read for Command Code, GitHub Copilot, OpenCode Go, Z.ai, DeepSeek and OpenRouter. Cached usage is dropped when a key changes, and a provider's models are listed when it is opened (#13933, #13935, #13937, #13960, #13962, #13964, #13970, #13974, #13987).

### Neo
- Compaction limits are set per model, and Neo compacts at the end of a turn on small-window models (#13949, #13956).
- Neo's folder is read from its root session row (#13979).

### Interface
- Form fields look editable in the light theme (#13958).

### API compatibility
- Compared with v0.70.0, the report lists 3 breaking, 0 risky and 18 safe changes. The pinned phone inventory (0.9.23) has 2 breaking operations and 2 safe ones.
- The question alternatives returned by `neo.question.answer`, `neo.question.hold` and `neo.question.retire` changed. Questions that carry a desktop action now include its page view.
- `session.runtimeSettings.update` accepts the `command-code` provider. `settings.provider.usage` and `work.adapters` report balances, and `neo.snapshot` reports compaction preferences.

## [0.70.0] - 2026-12-16

### Chat and approvals

- Standalone proposals appear in the main chat. Pending choices stay at the bottom, and every open question has a Remove action (#13520, #13579, #13584).
- The Inbox shows who owns each task. Design approvals link to a Markdown preview, and merge approvals show screenshots for UI changes (#13360, #13499, #13507, #13581).
- Video previews now accept worker recordings up to 100 MiB (#13363).

### Desktop and voice

- Desktop finishes one action before starting the next. It keeps window leases for the worker slot, checks that the approved window is in front, and tells a waiting worker how an approval ended (#13457, #13587, #13590, #13599, #13620).
- When two microphones hear the same words, Neo saves one message. Live voice filters out Neo's own reply and resumes interrupted speech after a reconnect (#13322, #13327, #13331, #13354).

### Configuration and workers

- The daemon reads settings from `config.json` in its data directory. Use `hyperneo config show` to inspect settings and `hyperneo config migrate` to migrate them (#13336, #13344, #13347, #13348, #13352).
- Workers can send a structured question with `hyperneo send --question`. Oversized instructions are rejected before a worker starts so the task stays intact (#13365, #13374).
- Neo considers usage across time windows when ranking providers and picks a model within each provider based on task size (#13320, #13324, #13332).
- Codex chats over OXAP support steering a running turn and native compaction. A chat's `/autocompact` setting overrides the model default (#13357, #13358, #13418, #13440).

### Responsiveness

- Long todo cards open 50 rows at a time. The Inbox, sidebar and chat skip updates to unchanged rows (#13377, #13380, #13382, #13384, #13392).
- Work searches can run in parallel and stop once they have enough recent matches. Rewinding a chat and opening file previews leave the daemon free to answer other requests (#13432, #13479, #13493, #13511, #13513).
- More database work runs in the background, including session lookups, worker status checks and proposal approvals (#13487, #13565, #13606).
- Schedules, providers, pairing, MCP settings, Space pages, nightly review, pull request sweeps and merge checks read in the background too (#13657, #13659, #13677, #13683, #13715, #13749, #13765, #13771, #13783, #13787).
- Read checkouts keep their disk use bounded, and the daemon writes a daily archive of event-loop blocks and slow queries (#13646, #13858).

### Media in Neo

- Photos and videos appear in the Neo timeline, Neo questions, matter summaries and todos. Neo shrinks oversized photos before sending, and Read tool images open in one row (#13693, #13701, #13804, #13820, #13821, #13824, #13847).
- Web loads Neo's saved conversation from the timeline API, and the timeline history RPC is registered (#13811, #13917).

### Desktop

- Up to four Desktop workers run at once, admitted in arrival order (#13632).
- Desktop refuses a click that would press one of two controls or one scrolled out of view, and retries an approved input in the foreground after a refusal (#13792, #13812, #13921).
- Delete approvals name one exact confirmation dialog, and combined deletes are confirmed on web and Desktop (#13709, #13723).
- Chrome workers reuse the account profile, send automation events from HyperNeo and recognise a Return in the address bar (#13717, #13731, #13736, #13743).
- The Desktop window reopens from the Dock or menu bar, and a visible macOS dialog is flagged in window lists (#13728, #13760).
- Desktop shows a banner when an approval card opens, and the build reply lists supported features (#13863, #13923).

### Neo and paired workers

- Paired workers queue follow-ups, reuse within the same matter, compact before a new todo and archive when finished. Neo guides you to paired daemons for named machines (#13628, #13629, #13634, #13640, #13642).
- Idle Neo and Codex workers compact at a natural turn end, and at the hard limit mid-turn (#13861, #13866).
- Neo batches progress wakes on a ten-minute deadline and reminds itself once about related open questions at turn end (#13593, #13816, #13856).
- When a todo is added, Neo picks the worker model by usage (#13754).

### API compatibility

- Compared with v0.69.0, the report lists 52 breaking, 9 risky and 137 safe changes. The pinned phone inventory has 5 breaking operations and 7 safe ones.
- Removed: `neo.front.model.set` no longer has the `autoCompactPercent` input or result field (#13889). This is breaking for clients that send or read it.
- Pass both `args.pid` and `args.window_id` for `click`, `double_click`, `right_click`, `drag`, `press_key`, `scroll`, `set_value` and `type_text`. This applies to `desktop.call` and to `message.send` questions containing a desktop action. Older clients that omit either field will see their requests rejected (#13620).
- `message.send` accepts another desktop action, and `neo.speech.ack` and `neo.speech.listen` accept the last applied publication sequence. Speech acknowledgments also accept `audio_end`.
- `desktop.call` adds an action and reports queue occupancy. `neo.model.rank` accepts task details and returns sizing and routing information. Todos can reference a ranking, and `neo.open` and `neo.snapshot` include task owners and steps.

## [0.69.0] - 2026-12-13

### Clipboard approvals

- A desktop worker can ask to copy text to the clipboard through an approval card. Approving the card has Desktop run that exact copy once (#13294, #13296, #13298, #13300, #13302, #13306).

### Cards and reminders

- Neo is reminded about pull requests nobody moves on and agent-filed issues nobody took. If nothing happens after that, you get a card (#13248, #13251, #13252, #13256, #13258, #13270).
- When a worker stops at a Claude Code prompt, Neo gets it as a question it can relay, and the step cannot start waiting while the prompt is open (#13238, #13243, #13247).
- The merge sign-off card opens when a todo is waiting for that merge, and a held pull request sign-off is kept for merge cards (#13292, #13305).
- Approval cards are easier to discuss and name what they could not read (#13223, #13288).
- Neo acts on what the nightly review left unfinished, and the report speaks to you in everyday words (#13190, #13204).
- Refused pull request notices stay out of Neo's turns, and refused todo follow-ups reach Neo in its next attention round (#13171, #13197, #13260).

### Files and pictures

- Messages with several pictures open in a gallery, and checked picture links show thumbnails (#13282, #13286).
- The web checks that a file is available before offering a preview, and says why a file cannot be opened. Files named on session-only cards open (#13241, #13265, #13269, #13274, #13280, #13284).

### Voice

- Spoken replies play on every listening device, and you can see when live voice moves to another client (#13272, #13278).

### Claude Desktop and Codex workers

- Claude Desktop workers start and reopen more reliably. HyperNeo reuses the saved helper, replaces a stopped helper or a starter that no longer opens, opens a connected session without a nine-second wait, and restores an archived session when you open it (#13159, #13163, #13166, #13183, #13185, #13211, #13219, #13277).
- Claude Desktop engines from 2.1.341 reach the mods bridge, and the bridge accepts exchanges only from the Desktop process that owns the session (#13176, #13178, #13240).
- A worker whose turn was cut by a Claude Desktop restart continues, and Desktop finishes shutting down before its replacement starts (#13244, #13263).
- A Claude worker's permission mode is read from its transcript and stays known while it is busy (#13170, #13228).
- A todo is bound to the worker Neo starts for it by hand (#13307).
- Archive a linked chat from its menu, and Archive chat keeps working on a finished step. Archive checks read closed Codex state (#13155, #13162, #13187).

### Messages and restarts

- Messages a restart cut off before the model read them are sent again. Messages reach a running or follow-up turn even when it is over the compaction limit (#13212, #13215, #13222).
- Neo can reply to a human message that is still queued, and finds a follow-up's answer by its message id (#13206, #13233).
- Restart recovery no longer freezes the daemon on a long chat (#13231).

### Speed and reliability

- The daemon stays responsive on a large history. Searches, worker status, merge approval, worker folder checks and message lookups run on the background reader or use small indexes (#13191, #13194, #13195, #13201, #13203, #13208, #13216, #13217, #13220, #13225, #13226, #13229, #13230, #13235, #13237).
- A step's worker status is stored in one place (#13249, #13253, #13257).
- Freeze and slow-query logs record how busy the machine was, which program started, and whether the daemon was working or waiting (#13188, #13224, #13234).

### Security and pairing

- Dependencies with known high-severity vulnerabilities are updated (#13200).
- A device waiting for pairing approval gets its deadline back, and the join approval message is accurate for phones (#13207, #13261).
- Desktop zoom requires the target process ID, and a desktop action without a window revision says so (#13267, #13290).

### Upgrade notes and API compatibility

- `desktop.call` zoom now requires `args.pid` (#13290).
- Compared with v0.68.0, the pinned phone inventory (0.9.23) reports 4 breaking, 1 risky and 0 safe operation changes. The full report lists 6 breaking, 15 risky and 1 safe change. Cards gain a `clipboard` action kind, so an older app that reads card actions strictly may fail on a clipboard card. `file.reference.read` now accepts `maxBytes` 0 for a metadata check and can return `unknown_folder`, `unreadable` or `source_unavailable` (#13274, #13300).

## [0.68.0] - 2026-12-10

### Neo and its helper

- A helper now takes routine chores off Neo. When worker reports or stuck steps pile up, or one has waited five minutes, the helper handles them without interrupting Neo. It can read, and continue, park or finish todos, but has no shell or web access. Neo and its helper never work on the same matter at once, and anything the helper leaves goes back to Neo (#12873, #13017, #13039, #13053, #13102, #13104, #13124, #13143).
- Neo reviews the previous day every night and posts one short morning report in your language, with the full findings in its details. The review uses your saved model route when there is one (#12575, #12936, #13009, #13081, #13126).
- Neo can ask you a question without opening a matter first. Proposed work stays out of the matter list until you approve it (#12932, #12947, #13046, #13068).
- Neo receives updates together in prioritized rounds instead of one message at a time (#12734, #12756, #12770, #12772, #12778, #12780, #12782, #12786, #12789, #12822).
- New worker briefs include saved memories that match the task (#12746, #12764).

### Cards and approvals

- More of Neo's cards and their answers appear in your language, in English or Chinese. This covers plan and merge sign-off, settings and rule proposals, goals, setup, and work that has not moved for a day (#12907, #12911, #12941, #12945, #12956, #12983, #12995, #13012, #13065, #13066, #13090, #13091, #13098).
- Sign off a design and its implementation steps on one card. HyperNeo then merges the design and starts the steps. A pull request held only for your sign-off gets one Merge card, and a new push retires it (#12752, #12905, #12913).
- Only you can pause a step, by pressing Pause or asking Neo in chat. A paused step shows a Resume button and no longer opens another card (#12902). A stuck step brings back its matter's open card instead of adding a new one (#12904).

### Voice, video and web

- Web voice shows live text while you speak, in both Neo and session chats. Recording resumes after a dropped connection, and a reload or crash no longer loses what you recorded (#12569, #12797, #12849, #12851, #12858, #12870).
- Send MP4 and MOV videos of up to 100 MiB to Neo from the web, and play them back from the sent message (#12817, #12826, #12923).
- Mermaid diagrams render in file previews (#12275). Long turns stay together with the prompt that started them (#12520, #12542).
- Neo cards, goals, schedules and desktop controls refresh when something changes instead of waiting for a timer (#12742, #12801, #12832, #12834, #12836).

### Setup and signing in

- Set up the first browser with a guided flow from Desktop or `hyperneo open`. A new browser can ask to join and show a match code, which you approve on a paired device or in the terminal. This replaces typed browser pairing codes (#12603, #12605, #12608, #12609, #12623, #12625, #12644, #12655).
- On first launch, Desktop asks whether to run HyperNeo on this computer or connect to another one. Join with a pairing link and switch servers from the tray menu (#12646, #12657). The web drawer has a QR code with the server address for phone setup (#12951).

### Desktop control

- Sensitive desktop actions, such as payments, sending and deleting, need an approval card or are left for you to do. The card shows the window, target and text. Approving it runs that exact action once, after checking that nothing has changed (#12793, #12820).
- Choose which of your saved desktop models a todo uses (#12574, #12581, #12585). Desktop workers hand off to a fresh conversation before their context fills up (#12616, #12629).
- Desktop workers confirm that a copy reached the clipboard before reporting it done, and can save clipboard data to a private file with your approval (#12531, #12540, #12554, #12560).

### Workers and plan usage

- Neo can compare the Claude and Codex plan usage left on each machine and rank workers by the weekly room left per day until reset. Your saved routes and rules still come first (#13014, #13033, #13049, #13078, #13116, #13118).
- A todo stays open while its worker's folder has unsaved files, and HyperNeo refuses to archive that worker. The worker gets the list of files to clean up (#12990, #13059).
- Claude Desktop workers start reliably, keep the model you asked for, and free their slots when finished. Remote Control stays off until you open a linked worker (#13061, #13094, #13108, #13130, #13139, #13141, #13147).
- Neo can show the question a Codex worker is waiting on. Codex workers can schedule their own wake, and follow-ups start after a stopped turn (#12577, #12630, #12852, #12953). Read saved Cursor Desktop conversations, and archive Cursor CLI sessions in HyperNeo (#12718, #12723).
- Each kind of pull request wait has its own time limit, which you can change in Settings. Neo hears when CI or a review never reports. A pull request with no checks merges only if its repository allows it (#12720, #12811, #12987, #13006, #13057).

### Speed and reliability

- The daemon stays responsive with a long history, because more database reads and writes run in the background. macOS no longer slows the background service's disk reads (#12841, #12844, #12856, #12868, #12874, #12974, #12985, #12996, #12997, #13000, #13079).
- Restarts wait briefly for running worker turns, and workers cut off by a restart continue afterwards. A stale database lock no longer stops the daemon from starting (#12322, #12567, #12976, #13088).
- Custom endpoint sessions keep working after you edit their settings. Model server failures are shown as failures instead of overload (#13110, #13121, #13137).

### Upgrade notes and API compatibility

- Update attached daemons together with this one. A daemon on an older release cannot report whether a worker's folder is clean, so todos using its workers can stay blocked (#12990).
- OXAP moves to 0.2. If a host still has older OXAP state, HyperNeo shows the instruction for moving it and does not move it for you (#12615).
- Thinking levels use one set of names. Saved settings are upgraded automatically, but requests that send old names such as `think8k` are refused (#12502, #12510, #12516).
- Compared with v0.67.1, the pinned phone inventory (0.9.23) reports 4 breaking, 4 risky, and 5 safe operation changes. The full report lists 51 breaking, 45 risky, and 157 safe changes. The eight `neo.ask.*` operations are removed; use `neo.matter.*`. Older phone apps that still call `neo.ask.*` cannot open or close a matter or load its finished todos, so update the phone app first (#12597, #12754).

## [0.67.1] - 2026-12-05

This release includes the changes listed in the [v0.67.0 changelog](https://github.com/lsm/HyperNeo/blob/v0.67.0/CHANGELOG.md#0670---2026-12-05).

- Retry the temporary disk image eject during macOS installer packaging, with a force eject limited to the image created by the bundler (#12499).
- Give todo workers dedicated MCP tools to report to the assigning Neo and inspect available operations and their schemas (#12497).
- Let waiting desktop workers periodically check conditions only they can see. At the review deadline, Neo takes another look while the worker remains assigned to the wait (#12484, #12492).
- Accept both thinking-level vocabularies in runtime settings and display the same label for equivalent levels (#12490).
- Name the unfinished steps when Mark done is refused in web chat, including legacy steps that still block completion (#12486).
- Document the worker workspace cleanup design, including exclusive ownership and a recorded handoff before deletion (#12489, #12496).
- API compatibility since v0.67.0. The pinned phone inventory reports 3 breaking, 0 risky, and 0 safe changes. The full report lists 30 breaking, 21 risky, and 9 safe changes. The phone report flags the expanded thinking-level values in `neo.open`, `neo.snapshot`, and `state.session`. Since the last published release, v0.66.0, the phone inventory reports 4 breaking, 1 risky, and 3 safe changes.

## [0.67.0] - 2026-12-05

### Neo chat and Inbox

- Answer standalone questions in the Inbox, including daemon approvals that are not tied to an ask. Finished asks stay in Neo’s conversation so you can return to them (#12356, #12360, #12394, #12286).
- Open or answer a card directly under the Neo message that refers to it. Answered cards keep their place in web chat, with a short recap of the answer. Neo’s acknowledgment links back to the message you sent, and unanswered messages can prompt a follow-up. Workers can tell where a question’s answer came from (#12270, #12366, #12404, #12411, #12466, #12403, #12424, #12445).
- Neo can record a clear chat reply as an answer. Protected decisions still require the card’s buttons. Browser pairing requires the human to enter the code (#12338, #12342, #12350, #12330).

### Desktop control and workers

- Desktop setup walks you through the permissions and optional Locked Use setup. Missing setup steps are named, and the Desktop app can open the guide when a worker needs them. When the Mac is unattended, a worker can bring a hidden window forward before reading it, including windows on another macOS Space where the app supports it (#12400, #12415, #12427, #12430, #12472).
- Desktop action approval cards show the exact action a worker requested. The daemon records what happened to an approval across restarts and records an unknown outcome if it loses the desktop reply (#12449, #12460, #12464, #12474).
- Linked Claude Desktop sessions can stay available while Neo is using them, even across paired daemons. Remote Control stays on for workers you renamed. Desktop replaces compacted or unresponsive helpers and can open the cleanup helper when slots are full (#12277, #12398, #12406, #12410, #12417, #12423, #12428, #12432, #12434, #12440).
- Link or follow busy Codex threads by their full ID. A temporarily busy status check preserves the assigned worker and queues new input. Scheduled wakes keep working, and worker archives wait before retrying an undelivered request (#12438, #12447, #12451, #12462).

### Goals and model settings

- Neo asks you to confirm that a goal’s measured result meets the standard you set before completing it (#12351, #12408).
- Neo keeps your compaction settings when you change models, uses the configured desktop model list for todos, and checks custom endpoints for desktop support. OXAP session details show attached MCP servers, and switching from GLM to Anthropic preserves MCP history (#12328, #12344, #12346, #12347, #12358, #12453).

### Maintenance and API compatibility

- Updated DOMPurify to 3.5.0. The system map shows stages that make decisions or transform data, and pipeline checks track more effects outside pipelines (#12354, #12332, #12336, #12348).
- Compared with v0.66.0, the pinned phone inventory reports 1 breaking, 3 risky, and 3 safe operation changes. The full report lists 5 breaking, 4 risky, and 32 safe changes. The phone compatibility check flags a changed `neo.question.answer` result for standalone questions. Inbox rows can now omit an ask ID, and conversation reads can report an acknowledged status.

## [0.66.0] - 2026-11-30

- Todos: a started todo can wait for another todo (`core.todo_done`), stuck todos can wait instead of holding, a new CI wait (`coding.checks_passing`), and approval honors cross-model review (#12089, #12082).
- Workers can schedule their own wake with `schedule.self.create`, `schedule.self.list` and `schedule.self.delete` (#12073).
- Goals: remove goal schedules, the goal journal writers and cycle prompts; tell Neo to create goals that run in rounds; start a goal step where its ask's coding work started (#12071, #12088, #12069, #12075).
- Goal rounds: require a planner, a sink and a done test; accept worker handoffs, cite goal events when measuring progress, and require a met reading with no open steps to complete. A round can wait for a slow reading and wake when a new event arrives or the deadline passes (#12247, #12253, #12292, #12311).
- Desktop control: edit its models in web Settings, and resume Locked Use after ten quiet minutes (#12086, #12081).
- Claude Desktop: start workers with Remote Control off, free a slot and confirm Remote Control when opening a worker, and turn it off for idle HyperNeo workers. Replace outdated helper briefs when needed, archive replaced helpers, and reuse live ones (#12091, #12093, #12104, #12107, #12137, #12150, #12152, #12154, #12184).
- Desktop workers: close the Chrome windows a worker opened, allow 1Password fill windows on browser-enabled work, and raise hidden windows for reads while the Mac is unattended (#12157, #12161, #12163).
- Worker questions: surface pending questions from Claude Code, Codex, Copilot Desktop and CLI, and built-in workers in Neo. Ask Neo before denying Cursor or Antigravity CLI permissions. Apply Copilot Desktop defaults before kickoff and respect managed startup restrictions (#12273, #12284, #12294, #12297, #12299, #12301, #12305, #12307).
- Worker dispatch: let `work.start` choose permission modes across HyperNeo, Copilot, Codex, Cursor and Antigravity, accept saved repository and worker locations, and page through `work.find` results (#12127, #12131, #12138, #12155, #12136, #12176).
- Work activity: give deliveries and session changes a position, sync session state across adapters or on demand, and expose changes to paired clients through `work.activity.read` and the `work.activity` event (#12106, #12125, #12128, #12142, #12143, #12144, #12145, #12148, #12149, #12151, #12153).
- Worker archives: let the human approve an archive by card, retry pending archives and archive reopened workers again. Preserve unsaved work and checkouts in use, unlock idle worktrees for cleanup, and reclaim archived worktrees when generated output or an exact landed squash can be verified (#12141, #12179, #12185, #12188, #12189, #12233, #12291, #12309).
- Plans and todos: record worker report kinds and remaining work, close an assigned todo after its check passes and its doer reports nothing left, and check plans even without a recorded doer. Record which steps write plans and where asks and questions came from, require step instructions, and finish standalone plans when their design PR merges (#12126, #12130, #12165, #12172, #12174, #12178, #12206, #12207, #12212, #12218, #12255).
- Neo Inbox: give each open step one of four states, group work waiting on Neo, let cards set and release waits, and surface the turn list in plan context and on a periodic wake. Ask the human when a turn has waited a day (#12169, #12181, #12197, #12200, #12209, #12213, #12215, #12216, #12226, #12248, #12261, #12263, #12290).
- Usage limits and PR waits: read Claude weekly limits and their reset times, suspend calls and relays on a limited driver, and resume its waiting todos at reset. Keep CI and review waits quiet, refresh blocked merge status, and resume workers after prerequisite PRs merge (#12187, #12195, #12221, #12239, #12242, #12260, #12282).
- Usage: record Claude and Codex call usage with source attribution, and show the same totals in Settings, `hyperneo usage` and `usage.query` (#12191, #12203, #12220, #12229, #12240).
- Neo memory: review after every 20 human messages, improve recall from individual sentences and during cold embedding, and limit memory lookup during prompt assembly (#12204, #12217, #12228, #12231, #12245).
- Chat and web: show card replies inside their cards, keep a choice card open if a reply picks nothing, and stop adding a notice to quoted choice replies. Keep Neo's model and thinking selections in sync, show the Codex context ring for OXAP sessions, and keep focused conversations moving. Voice Retry resends a recording if transcription failed (#12062, #12135, #12170, #12192, #12196, #12202, #12208, #12223, #12225, #12281).
- Maintenance: update dependencies, refresh verification for desktop control, external replies, queued sends, card waits and compaction, and stop verification services before removing their run data. Document desktop model settings, Locked Use, worker-opened Chrome windows and answered cards (#12077, #12079, #12084, #12094, #12140, #12147, #12159, #12199, #12235, #12238, #12257, #12265, #12267).
- API: v0.65.0 -> v0.66.0: phone-used operations: 0 breaking, 0 risky, 7 safe. All changes: 38 breaking, 15 risky, 71 safe. Removed `goal.facts`, `goal.journal.append`, and legacy goal scheduling fields. `goal.session.create` requires a planner and sink, and round actions require `measure` in place of `evidence` on completion. Added `goal.step.handoff`, optional `goal.round.wait.until`, `schedule.self.*`, `usage.query`, and the work activity operation and event. Todo creation now requires a plan flag and an instruction.

## [0.65.0] - 2026-11-29

- Goals run in rounds: a planner places goals into rounds, each round runs in its own session and ends when it goes idle, goal steps become Neo todos, and legacy goals migrate into rounds (#12015, #12024, #12009, #12005, #11997, #11984, #12060).
- Show a goal that waits on the human in Neo's cards and the Goals UI (#12043).
- Split agent waits from human holds, with a new `neo.todo.wait` and a `waiting` blocker (#12003, #11955, #12054, #12011).
- Require provider, model and effort on every session start, `work.start` and the new-chat form (#11958, #11972, #11966, #11981, #11988).
- Antigravity Desktop: start, rename, archive and stop conversations, read their history and report turn facts (#12035, #11982, #11992, #11994, #11977). Antigravity CLI: read history and report turn facts (#12030, #12022).
- Cursor CLI: steer a running turn and report turn facts (#12033, #12037). Steer a running HyperNeo session (#12027).
- Copilot: run chats on OXAP with one ACP adapter per model, refuse unloaded models and fail a turn when the model is not available (#12007, #12013, #12021, #12047).
- Start, stop and archive Claude Code background sessions (#12031). Unarchive sessions by ref on every supporting driver (#11970).
- Desktop workers: keep Safari and the browser behind the person's work, and send background clicks to controls without pointer events (#12001, #12039, #12050, #12017). Upgrade the guarded Cua driver to 0.67.0 (#11963).
- Voice: apply the provider preset from the human's choice and refuse stale saves (#11961, #11950).
- Web: match the question card to the phone's, give each Neo session step its own icon and color, and give each Inbox state one name (#11953, #11951, #11999).
- Other fixes: coalesce Neo snapshot reads during change bursts, accept Desktop engine 2.1.331 in the mods bridge, and refuse OXAP provider switches before checking the Codex model (#12056, #12040, #11990).
- API: v0.64.0 -> v0.65.0: phone-used operations: 2 breaking, 3 risky, 0 safe; all changes: 18 breaking, 22 risky, 34 safe. The phone-used breaking flags are `neo.open` and `neo.snapshot`: `humanQueue.counts` keys changed with the Inbox state rename, and the `humanQueue.items` union changed. `neo.todo.hold` drops `until`, `reviewAt` and `standing`; `neo.session.unarchive` takes `ref` instead of `sessionId`.

## [0.64.0] - 2026-11-28

Changes since v0.63.0 (0.63.1 was bumped but not tagged; its fixes ship here).

- Give Neo its own memory with any-word, Chinese-English and vector recall (#11925, #11931, #11933).
- Require provider, model and effort on every Neo dispatch entry point, with a required-identity gate (#11879, #11880, #11921, #11927, #11897, #11929).
- Send to Antigravity Desktop conversations (#11935). Let Antigravity, Copilot CLI and every external driver reply with `hyperneo send` (#11698, #11701, #11695, #11731).
- Add the Cursor CLI driver: start, send, history, model and effort (#11699, #11903, #11906, #11736, #11754).
- Connect remote MCP servers over daemon-owned OAuth, with Slack, Jira and Basecamp presets and Settings connect, reconnect and disconnect (#11783, #11806, #11814, #11818, #11824, #11830, #11831, #11833, #11835, #11837, #11841, #11847, #11851, #11856, #11874, #11876).
- Desktop workers: one worker at a time on the Mac, approved-app scoping, ordered screenshot-capable model lists with fallback, collapsible observations and an isolated worker (#11885, #11774, #11839, #11788, #11858, #11866, #11793, #11804, #11798).
- Ship the Locked Use guardian as a named helper app and show per-display wallpaper during Locked Use (#11819, #11630).
- Neo: list waits under a Waiting tab, show open card questions in web chat, match the web composer to the phone, refine the workspace and sort the Inbox like the phone (#11889, #11891, #11909, #11843, #11882, #11860).
- Neo todos: plan todos and plan completion, hold wake conditions, a clean worker for every todo, audit decisions and queued-work descriptions (#11799, #11810, #11825, #11808, #11750, #11781, #11816, #11718).
- Run the daemon as a macOS launchd service from the CLI (#11714). The desktop app starts its own local daemon and signs it with its own entitlements (#11654, #11727).
- Codex: keep start turn and send message ids, register Desktop projects through the app-server and restart it when it goes away (#11801, #11821, #11716, #11723).
- OXAP: attach HyperNeo operations to Codex chats, enable thinking controls, route DeepSeek through catalogued providers, validate harness paths and stop replaying accepted prompts (#11849, #11623, #11778, #11616, #11624).
- Serve chat operations over loopback MCP (#11775). Stage phone attachment uploads (#11765, #11768).
- Voice: type the live transcript out smoothly and keep several dictation chunks in flight (#11895, #11917, #11862).
- Remote daemons: edit paired daemons, test with the saved pairing credential and route work replies by paired identity (#11796, #11752, #11786, #11693).
- Keep Anthropic on the selected login and its usage on the active login (#11743, #11640). Respect Thinking Off with llama.cpp overrides and named efforts on custom Messages models (#11761, #11872). Offer DSH for OpenCode Go chats (#11791).
- Other fixes: desktop preview tabs, Goals tab, goal and rule cards, Claude Desktop routing and relay mode, PR notices, Neo pack sweeps, Neo publish refusals and shorter compaction summaries (#11878, #11864, #11706, #11738, #11745, #11710, #11735, #11809, #11756, #11912, #11758, #11762, #11759, #11923, #11789, #11724, #11771).
- API: v0.63.0 -> v0.64.0: phone-used operations: 3 breaking, 0 risky, 4 safe; all changes: 6 breaking, 12 risky, 97 safe. The phone-used breaking flags are conservative: `neo.message.send` content widens to accept staged uploads (old payloads still accepted), and `humanQueue.counts` gains a required `others` key. `neo.coding.assign` candidates now require `model` and `effort`.

## [0.63.1] - 2026-11-25

- Let the Claude inbox accept senders on an attached daemon (#11693).
- Let Antigravity workers run the `hyperneo send` reply command (#11698).
- API: v0.63.0 -> v0.63.1: 0 breaking, 0 risky, 0 safe changes.

## [0.63.0] - 2026-11-24

- Compact a reused worker before its next todo (#11652). Let Neo change a worker's runtime settings (#11634).
- Start Copilot sessions on the selected client and deliver images sent while a Copilot tool call is pending (#11659, #11665).
- Show chat failures inside the conversation and keep long error toasts clear of Send (#11615, #11636).
- Separate the Steer and Next queue display and show a sending spinner (#11663). Consolidate chat header actions into the Chat actions menu (#11661).
- Keep OXAP chat sends working, clarify image limits, and report observed OXAP chat telemetry (#11631, #11619, #11622). Stop Claude Code retries for rejected Codex images (#11626).
- Restore OpenAI model choices in existing Claude Code chats (#11642). Honor Thinking Off by custom endpoint protocol (#11646).
- Stop paying for extra Neo and Codex model calls (#11650). Wait 30 seconds for web model switches (#11656).
- Hold held-only asks out of the waiting list (#11657).
- Remove the project `.mcp.json` (#11688).
- API compatibility since v0.62.4. The pinned phone source inventory reports 0 breaking, 0 risky, and 0 safe changes. The full report adds 10 safe changes, including new `copilotClient` fields and the `work.reconfigure` operation.

## [0.62.4] - 2026-11-23

- End Locked Use when a native worker turn stops, including during unlock (#11602).
- Hold the Locked Use covers until macOS relocks to avoid exposing the desktop (#11604).
- Archive Claude Desktop worker sessions through the app (#11598).
- Fix reopening DeepSeek sessions by updating OXAP (#11610).
- API compatibility since v0.62.3. No API surface changes. The pinned phone inventory reports 0 breaking, 0 risky, and 0 safe changes.

## [0.62.3] - 2026-11-23

- Cover the full macOS display during Locked Use and relock after a delayed unlock (#11590, #11532).
- Notarize and staple both macOS release disk images (#11600).
- Add GLM-5.4 to the GLM provider catalog (#11593).
- Discover Antigravity Desktop conversations (#11597).
- API compatibility since v0.62.2. No API surface changes. The pinned phone inventory reports 0 breaking, 0 risky, and 0 safe changes.

## [0.62.2] - 2026-11-23

- Fix unlocking the macOS lock screen with Locked Use (#11573).

### API compatibility

Compared with v0.62.1, the pinned phone source inventory reports 0 breaking, 0 risky, and 4 safe changes. The full report flags 5 changed topic input limits and lists 11 safe changes.

- Topic inputs now allow up to 12 display cells. The diff flags the removal of the previous string length limit in `neo.ask.propose`, `neo.ask.topic`, `neo.todo.add`, and `neo.topic.merge` as breaking.
- The API adds `neo.session.unarchive`, ask topic source fields, and human queue topic lists.

## [0.62.1] - 2026-11-22

- Install or remove Locked Use from the HyperNeo Desktop tray on macOS (#11515).

### API compatibility

Compared with v0.62.0, there are no API surface changes. The pinned phone source inventory reports 0 breaking, 0 risky, and 0 safe changes.

## [0.62.0] - 2026-11-22

- Locked Use on macOS. HyperNeo Desktop starts the guardian so authorized desktop control can continue while the Mac is locked (#11500, #11503).
- Add a drill-down system map and simplify the Neo Inbox (#11495, #11501).
- Add a Codex setup command for the shared app server, ask before enabling it, and explain recovery when Codex Desktop already controls a thread (#11462, #11477, #11480).
- Restore desktop control after the driver exits and improve screenshot sharing in Neo (#11476, #11491).

### API compatibility

Compared with v0.61.0, the pinned phone source inventory reports 0 breaking, 0 risky, and 0 safe changes. The full report adds one safe operation, `system.codex.setup`.

## [0.61.0] - 2026-11-21

- Open and control GitHub Copilot Desktop sessions, including when the CLI is unavailable. Compact idle Copilot Desktop and CLI workers, steer active Copilot turns, and pass the selected reasoning effort to Copilot CLI (#11398, #11439, #11387, #11425, #11431, #11422).
- Approve desktop access in a macOS dialog and limit a worker to the apps you approved. Workers reserve their own windows, take turns using the foreground, report when the screen is locked, and release leftover desktop drivers after a daemon restart (#11356, #11394, #11423, #11432, #11420, #11435).
- Add the Codex app-server bridge and its setup runtime. Use the shared app-server to create, resume and archive threads when appropriate, and explain when Codex Desktop already owns the thread (#11437, #11448, #11359, #11367, #11416, #11390).
- Organize Neo work into Inbox, Scheduled and Goals tabs. Show queued asks as full cards and let people request work directly without a proposal card (#11371, #11375, #11364, #11414).
- Configure voice providers in settings and manage voice keys separately for each host (#11347, #11152).
- Restore Claude sign-in recovery, improve project grouping in the sidebar, and support the first message in OXAP DeepSeek sessions (#11381, #11368, #11408).

### API compatibility

Compared with v0.60.3, the pinned phone source inventory reports 4 breaking, 0 risky, and 2 safe methods. Across all schema changes, the report lists 21 breaking, 2 risky, and 38 safe changes.

- Desktop app approvals move to the macOS dialog. Question results from `neo.ask.read`, `neo.open`, `neo.question.answer`, and `neo.snapshot` drop the `desktop_control` kind and its `app` and `todoTitle` fields.
- API callers that propose work now use `neo.ask.propose` in place of `neo.ask.open`.

## [0.60.3] - 2026-11-19

- Let people allow desktop control from a todo card and wait for app-wide desktop approval (#11168, #11165).
- Restore the desktop control migration for existing installations (#11273).
- Improve desktop permission guidance and worker reuse (#11256, #11258, #11260, #11262, #11268).
- Reuse exact-commit CI for release builds (#11281).

## [0.60.2] - 2026-11-19

- Connect Microsoft accounts for Outlook mail and calendar, and add Deepgram recorded voice and speech (#11077, #11099, #11103, #11106, #10885).
- Require human approval for new work, show todo outcomes, and add the human inbox (#11071, #11056, #10795).
- Let core choose coding sessions and allow session reuse per project (#11092, #11055).
- Improve Claude and Codex sign-in, session routing, worker release, and review notifications (#11116, #11120, #11114, #11052).
- Store voice provider credentials per host and give Neo resident tools their full action descriptions (#11126, #11147).
- Keep desktop control available for blocked workers and guide macOS permissions when needed (#11134, #11145).
- Fix fresh-install embedding startup and release SDK checks (#11182, #11136).
- Upgrade the pinned Bun runtime to 1.4.4 and fix release-tag ratchet checks (#11141, #11229).

### API compatibility

Compared with v0.59.0, the pinned phone source inventory reports 4 breaking, 0 risky, and 1 safe method. Across all schema changes, the report lists 13 breaking, 0 risky, and 46 safe changes.

- Question results remove `labels` and add `optionDetails` and `recommended`; `neo.question.answer` removes `when` and `where` inputs.
- Three safe operations were added: `voice.testConnection`, `voice.testLive`, and `voice.testSpeech`.
- The phone source inventory describes source usage, not proof of the installed binary's compatibility.

## [0.60.1] - 2026-11-19

- Store voice provider credentials per host (#11126).
- Give Neo resident tools their full action descriptions (#11147).
- Keep desktop control available for blocked workers (#11134).
- Repair the SDK download smoke check used by release builds (#11136).
- Upgrade the pinned Bun runtime to 1.4.4 (#11141).

### API compatibility

Compared with v0.60.0, the pinned phone source inventory reports 0 breaking, 0 risky, and 0 safe methods. The API adds three safe operations: `voice.testConnection`, `voice.testLive`, and `voice.testSpeech`.

## [0.60.0] - 2026-11-18

- Connect Microsoft accounts and use Outlook mail drafts, search, calendars, and events (#10898, #11077, #11099, #11103, #11106).
- Add Deepgram recorded voice and speech (#10885).
- Require human approval for new work and show todo outcomes and the human inbox (#11071, #11056, #10795).
- Let core choose coding work sessions and allow session reuse per project (#11092, #11055).
- Show refused Neo inputs and Front handoffs with retry actions (#11097, #11100, #11090).
- Improve Claude Code downloads, Desktop session routing, worker release decisions, and review notifications (#11116, #11109, #11111, #11120, #11114, #10958).
- Prompt for Codex device sign-in, configure OXAP harnesses in the UI, and forward the chat model to supported harnesses (#11052, #11089, #11023).
- Preview legacy worker ownership and allow forgetting empty sidebar projects (#11115, #11046).


### API compatibility

Compared with v0.59.0, the pinned phone source inventory reports 4 breaking, 0 risky, and 1 safe method. Across all schema changes, the report lists 13 breaking, 0 risky, and 41 safe changes.

- Question results remove `labels` and add `optionDetails` and `recommended`; `neo.question.answer` removes `when` and `where` inputs.
- The pinned phone source inventory describes source usage, not proof of the installed binary's compatibility.

## [0.59.0] - 2026-11-17

- Add goal schedules, reviews, metrics, and dedicated goal sessions (#10895, #10912, #10967, #10991, #10996).
- Let Neo organize asks into topics and merge related topics (#10946, #10966, #10972).
- Allow the first device to connect through the first-run setup link (#10930).
- Add OpenAI Realtime live voice and improve desktop control and error reporting (#10887, #10909).
- Preserve sessions the daemon did not start and brief replacement coding workers (#10965, #10956).
- Hold new starts when disk space is low and improve cleanup of finished work (#10937, #10899, #10962).
- Improve GitHub rate-limit handling, review tracking, and worker routing (#10888, #10907, #10944).
- Put Allow on the right of the desktop permission dialog (#10904).

### API compatibility

Compared with v0.58.0, the pinned phone source inventory reports 5 breaking, 1 risky, and 3 safe methods. Across all schema changes, the report lists 26 breaking, 14 risky, and 118 safe changes.

- Neo ask and question results remove `startTodos`; Neo open and snapshot remove `sessionMessages`.
- Neo ask todo union alternatives and publication text length constraints changed and require compatibility review.
- The pinned phone source inventory describes source usage, not proof of the installed binary's compatibility.

## [0.58.0] - 2026-11-13

- Rework Neo around a minimal ask/todo/card model: cards confirm, choose or reply, a card covers a list of todos, todos complete without a gate, and waiting on the human is read from cards (#10477, #10490, #10494, #10502, #10503, #10537).
- Make the front and Neo one identity in dual mode, with one front reply per human message, richer front answers from its own reads, and Neo answering the human directly (#10499, #10521, #10524, #10522, #10496, #10493).
- Rework todo lifecycle: todos start automatically, dependents decide their own step when a prerequisite is removed, every todo requires an explicit `after`, and changes return only the changed todo (#10529, #10511, #10510, #10548).
- Settle asks once their stalled-ask wake turn ends, refuse a second open ask for the same matter, keep unanswered message ids through compaction, and make the ask auto-settle sweep cheap at live scale (#10550, #10500, #10552, #10560).
- Ship the v2 one-time QR pairing flow over `/pair2/*`, list pending phones with cancel, pair from a QR on the web device page, and tell a later phone it waits for an owner device (#10440, #10474, #10555, #10558).
- Treat kimi-for-coding as the K2.8 preview and expose Kimi usage through provider operations (#10534, #10531).
- Let choice cards carry their own option letters, publish replies as text plus optional details, and send every human input to the full session (#10553, #10536, #10556).
- Make rule, setting and home-repository cards apply or keep, merge overlapping removal cards into one, and pin pack snapshot rows onto todo details (#10543, #10562, #10532).
- Fix web details: drop the mobile bottom tab bar, show a stopped query once inside its API Error card, show Your work once beside the right tabs panel, apply auto-compact percentages once, normalize numbers in short pull request forms, and read short pull request forms in the ask matter key (#10541, #10546, #10526, #10544, #10519, #10517).
- Run each desktop driver over a private inherited stream and resolve the verified desktop target and action class; forward Copilot images through the Anthropic bridge (#10513, #10515, #10491).
- Say a missing preview file may not be written yet, send the fixed notice when an acknowledged input gets no answer, and remove editing a sent message (#10539, #10507, #10489).
- Refactor GitHub watched storage into per-scope storage and create project sections on the DB writer (#10497, #9176).

### API compatibility

Compared with v0.57.1, the pinned phone source inventory reports 1 breaking, 1 risky, and 3 safe methods. Across all schema changes, the report lists 26 breaking, 1 risky, and 40 safe changes.

- Neo todo results remove the embedded `todos` list; `neo.todo.read` and `neo.todo.done` are added instead. `neo.todo.add` makes `after` required and removes `start`.
- `neo.question.ask` removes an input union alternative and changes `options` minItems.
- `neo.publication.read` raises `shortText` maxLength from 2000 to 4000; flagged breaking by the schema diff, but the phone reads it without a length limit.
- `neo.ask.read` adds a short todo-line result alternative returned only to MCP callers; RPC callers such as the phone keep receiving full todo entries.
- New operations: `neo.todo.done`, `neo.todo.read`, `settings.provider.usage`.

The inventory describes source usage at `5a35d4d4bcabb7866ddfc95212a775ebc465979b` (phone app 0.5.0 (6)), which predates the installed build; installed-client compatibility remains unverified. The [complete compatibility report](https://github.com/lsm/HyperNeo/releases/download/v0.58.0/api-diff.json) includes every classified change.

## [0.57.1] - 2026-11-11

- Ship the 0.57.0 changes below; the 0.57.0 tag was never published because its Intel macOS desktop build failed.
- Build the Intel macOS desktop app with Xcode 26 so its Metal dependency compiles (#10471).

## [0.57.0] - 2026-11-11

- Add opt-in dual-model conversations with a reusable front session, short and detailed replies, quoted context, spoken responses, and live model settings (#10419, #10425, #10430).
- Keep internal model handoffs and scheduled work out of the human conversation, preserve slash commands, and identify workers in reports (#10431, #10449, #10459, #10464).
- Mirror plans and todos to private GitHub Issues when enabled, with bounded calls, start holds, and closing-reference checks (#10325, #10333, #10336).
- Reduce Neo's resident tool definitions and support operation discovery by prefix (#10414, #10436).
- Apply explicit auto-compact windows and percentages to running sessions ahead of provider defaults (#10406, #10438, #10441).
- Follow discovered DeepSeek and Kimi models and preserve explicit context metadata (#10385, #10393, #10397).
- Play registered and live-file videos in web previews through bounded snapshot and range reads (#10347, #10353, #10359).
- Reserve idle, voice-free daemon restarts and preserve voice-stream diagnostics (#10400, #10375).
- Bundle the pinned desktop driver, isolate each worker's driver lifecycle, and proxy desktop tools through worker-owned sockets (#10317, #10365, #10373, #10401).
- Show recorded card times and relay answer provenance, and accept human card answers from relays (#10335, #10352, #10369).
- Confirm pairing with the code shown on the phone and expose terminal approval controls (#10281, #10252).
- Preserve selected asks for follow-ups and dispatch dependency-ready todo steps after approval (#10307, #10434).

### API compatibility

Compared with v0.56.2, the pinned phone source inventory reports 7 breaking, 4 risky, and 2 safe methods. Across all schema changes, the report lists 42 breaking, 47 risky, and 47 safe changes.

- Pairing removes `device.pair.approve.input.lastGroup` and `device.pair.pending.result.pending[].fingerprint`.
- Neo ask/todo results remove legacy `repo` fields. `neo.open` and `neo.snapshot` also remove `trimmed`.
- Artifact results add the `video` kind, classified as risky for older enum readers.

The inventory describes source usage at `5a35d4d4bcabb7866ddfc95212a775ebc465979b`. Installed-client compatibility remains unverified. The [complete compatibility report](https://github.com/lsm/HyperNeo/releases/download/v0.57.1/api-diff.json) includes every classified change.

## [0.56.2] - 2026-11-09

- Refresh Neo's prompt and notify it when a pack setting changes (#10295).
- CI: fall back to the pinned Bun package when the GitHub download fails (#10309).
- Keep coding todo sends in their worker repository, including renamed GitHub repositories (#10283, #10301).
- Guide multi-PR work through dependent todos and attach unclaimed worker PRs to their sole coding todo (#10285, #10297).
- Ship coding guidance as an SDK skill and finish composer interaction behavior (#10292, #10291).
- Release transcription slots and fallback upload resources when requests are cancelled (#10299, #10303).

## [0.56.1] - 2026-11-08

Includes the changes listed under 0.56.0.

- Avoid database-lock failures during concurrent task completion (#10287).

## [0.56.0] - 2026-11-08

### Neo and workers

- Keep open plans through context compaction and refuse completion while todos remain unfinished (#10100, #10103, #10108, #10153).
- Recover unavailable Codex threads with saved context and archive them through the owned app-server (#10206, #10256).
- Add opt-in OAP session transport with owned hub processes, tool events and recovery handling (#10128, #10134, #10136, #10169).
- Attach verified worker handoffs to cards and preview their artifacts (#10207, #10212).

### Web and voice

- Consolidate settings into Preferences, Connections & Services, and Sessions & Harness; expose model-specific thinking and delegation preferences (#10050, #10066, #10070, #10078, #10085).
- Show card topics and filter cards by topic (#10218, #10223, #10227).
- Preserve quotes, attachment placement and scroll position while messages update (#10058, #10059, #10075, #10079).
- Use Opus for web voice uploads and retry busy speech backends within the deadline (#10140, #10221).

### Pairing and security

- Add pairing QR codes, two-way human confirmation and terminal approval controls (#10234, #10242, #10248).
- Distinguish denied, expired and already-used pairing codes, and wait for pending approval (#10225, #10230, #10244, #10246, #10264).
- Keep the daemon data directory private to its owner (#10238).

## [0.55.2] - 2026-11-06

The v0.55.1 tag was never published: its desktop build failed on a wrong lockfile entry. This release carries the same changes.

### Web

- Web sessions load 50 messages at a time, and older ones through load-more (#10044).
- The Neo page keeps its input box when a session's raw transcript is too large to load (#10042).
- Sent photos show above the words, and sent text files show as cards (#10038, #10040).

### Neo and workers

- Sign-in, verification codes, forms, payment and commitments are now shared human preferences that every pack and worker follows; each defaults to the most cautious choice and Neo asks once when it first matters (#10036).
- A started todo waits for its unfinished prerequisites (#10022).
- Worker turn records no longer stop advancing after a compaction replays old timestamps (#10025).

## [0.55.0] - 2026-11-06

### Before upgrading

- Space is off by default, and compiled builds do not include it (#9915 and related moves). A compiled daemon started with `HYPERNEO_SPACE=on` exits with a clear error.
- ACP support and the OpenCode worker are removed (#9981, #10002). Copilot sessions are now discovered through its SDK.

### Neo and workers

- Neo is the default web entry and the only writer of human cards; cards that break the card rules are refused (#9888, #9890, #9902, #9930, #9946).
- A todo's pull requests are placed by the worker turn that produced them (#9892, #9995, #10005).
- Worker names and status sync into the DB, so readers no longer ask each worker live, which removes most event-loop stalls (#9926, #9937, #9960, #9980, #9999).
- Copy card links as Markdown, and read them with an origin-bound read-only agent credential (#9867, #9906).

## [0.54.0] - 2026-11-04

### Before upgrading

- WebSocket clients now require paired credentials (#9582). Pair every existing push relay **before upgrading** with `hyperneo pair --kind relay`; otherwise its pushes stop. Updating the daemon does not pair a relay automatically.

### Neo and workers

- Listen to the active composer's session and speak brief worker replies, while preserving Neo's explicit speech (#9638, #9563, #9554).
- Invite paired Neo contacts and exchange text with them (#9612, #9619, #9625).
- Report local worker-client health, reuse workers by resolved configuration and reconcile answers by exact input identity (#9550, #9522, #9235).
- Preserve merge retry budgets while CI is pending; hand zero-check PRs to the human by default unless explicitly opted in (#9627, #9603).

### Files and architecture

- Keep file references live, recognize paths beside Chinese text, preserve question quotes and limit Open to worker sessions (#9566, #9644, #9541, #9636).
- Separate Space extensions from daemon/web core and move GitHub polling decisions onto DB workers (#9578, #9580, #9584, #9608, #9656, #9658).
- Upgrade Claude Agent SDK to 0.3.316 (#9552).

### API compatibility

- Compared with v0.53.0, phone-used operations have **0 breaking, 1 risky, 2 safe** changes. Seven phone push payloads gain their first recorded schemas; historical payload compatibility is not asserted.
- Risky: `artifact.reference.resolve` adds `{accepted:false, reason:"client_upgrade_required", detail:string}`. Phone source checks `accepted` before decoding and treats unknown refusal reasons as `ArtifactRefused`; current file cards call `file.reference.read` instead.
- Non-phone breaking: `artifact.file.register` is removed. `work.start` input `message` now has explicit `maxLength:100000`; the old source enforced a 20000-character body limit through a refinement, so this is not simply a shorter input limit. Neither operation is called by the audited phone sources.
- Another non-phone risk: `work.read` can return `claude-desktop` and `copilot-cli` adapters. The full API report is included with release evidence.

## [0.53.0] - 2026-11-02

### Google connections

- Manage Google accounts in Connections settings and refresh grants through the daemon lifecycle (#9487, #9485).
- Search Gmail, read bounded threads and prepare unsent MIME drafts through MCP (#9488, #9491, #9492).
- Read bounded Calendar pages through MCP (#9493).

### Neo replies and files

- Open the session named in a Neo publication using the existing session links (#9499, #9501).
- Read current text and media from authorized file references, preview path links and show current-file cards in replies (#9505, #9507, #9509, #9511, #9513).

### Fixes

- Reject publication links that cannot be saved (#9497).
- Cap root Neo Bash commands at two minutes and explain timeout handoffs (#9495).
- Keep phone Work dialog titles inside the viewport (#9503).
- Retry failed daemon merge attempts with a durable limit (#9484).

## [0.52.0] - 2026-10-30

### Todo follow-through

- Remind Neo about each stalled todo, and daily about check-only todos; keep delivery reminders concise (#9436, #9450, #9430).
- Record a worker's final-line blocker and let Neo triage human blockers before asking the human (#9447, #9479).
- Retire Neo questions once their pack checks pass (#9441).

### Coding and PR merges

- Merge coding PRs from the daemon once saved merge policy and approval hold; isolate unreadable PRs in merge sweeps (#9432, #9444, #9457, #9454, #9475).
- Include saved merge facts in coding context (#9460).

### Voice

- Resume voice streams after a client disconnects, and accept Opus input for resumable streams (#9424, #9453).

### Fixes

- Route Claude sends by verified receiver ownership (#9473).
- Reclaim only scratch directories the daemon positively owns; keep SDK backup directory access during startup (#9439, #9452).
- Find unloaded cards in web Work search; distinguish report documents from home versions (#9413, #9481).
- Clean temporary directories owned by test fixtures (#9428).

### Groundwork

- Google connections: isolated status and credentials, identity checks during code exchange, one-use loopback consent and human lifecycle operations (#9470, #9476, #9477, #9482); shared account connections design (#8623).
- Move GitHub watched-repository, polling, filter and Space-enable persistence onto the DB writer (#9395, #9398, #9400, #9402, #9404, #9406, #9408, #9410, #9412, #9417, #9420, #9422, #9426).

## [0.51.0] - 2026-10-28

### Voice replies

- Add spoken Neo replies for the opted-in client and session; cancel pending speech on disconnect without replaying it on reconnect (#9298).
- Stream spoken reply audio from the daemon, and keep spoken replies from repeating what is already on screen (#9369, #9388).
- Queue Send while transcription is pending (#9261).
- Use explicit batch/live ASR endpoints; move recording storage and tool recovery writes off the daemon main thread (#9209, #9214, #9222).

### Quote Markdown and conversations

- Render quote excerpts as Markdown, preserve the browser context menu and improve message touch targets, folding and long-message readability (#9300, #9116, #9238, #9227, #9243).
- Attribute publications to the human input being processed; bind new todos and questions to its ask (#9293, #9338).
- Search Chinese card/message text, rank Work results and open references at the exact item (#9152, #9248, #9273).

### Todo status and scheduling

- Keep human-waiting todos waiting, and block completion when a required check is unmet (#9292, #9343).
- Follow through on idle workers, start dependency-ready steps under caps, and support holds and priorities (#9154, #9164, #9166, #9158, #9170, #9178, #9184, #9186).
- Show open questions in Work snapshots and collapsed cards; restore folding for completed todos and collect history in one dialog (#9226, #9205, #9239, #9253).

### Database writer work

- Revoke paired devices and observe connected-device revocations without blocking the daemon; move pairing approval, redemption, creation and human reset work to DB workers (#9302, #9304, #9270, #9278, #9295, #9315).
- Move session reminders, schedules, workspaces, GitHub inbox delivery, publication pages, turn vectors and coding-ledger operations through DB workers (#9143, #9252, #9266, #9228, #9215, #9321, #9325, #9247, #9208, #9218, #9244).
- Route global and Space extension configuration, GitHub Space settings and watched-repository reads through DB writers (#9377, #9379, #9381, #9383, #9385, #9389, #9391, #9393).

### Agent fixes

- Hold stalled streams until the network returns instead of failing the turn; let the query failure latch expire and park deliveries while it holds (#9375, #9371).
- Show the real dead-letter reason instead of a fixed kickoff banner (#9373).
- Pin the Copilot worker to SDK 1.0.28 / CLI 1.0.105 (#9353).
- Bound stream silence while tool calls are open; surface deferred restart, reconciliation and terminal query failures (#9284, #9285, #9110).
- Preserve model capacity across auto-compaction, stop old queries before fallback and bound repeated delivery parks (#9341, #9134, #9283).
- Prevent overlapping Desktop-owned sends, expose worker work locations and reuse idle workers at the same place (#9245, #9105, #9345).
- Fail the required CI gate when a required job is cancelled (#9311).

## [0.50.0] - 2026-10-27

### Added

- **Work cards**: Index asks, todos and questions for search; page older outcomes (#9061, #9010).
- **Session tools**: Apply saved tool choices through one session picker, including Space tasks (#8914, #9011, #9025).
- **Voice**: Choose the transcription language and reach voice settings directly (#8984, #9073).

### Fixed

- **Responsiveness**: Read transcript pages, message counts and todo turn completions off the daemon main thread; relay voice on a dedicated worker so main-loop stalls do not cut the stream (#8992, #9121, #9124, #9075).
- **Todo completion**: Honor passing checks across recorded states, recover interrupted starts atomically, bound repeated worker failures and stop SDK queries without an unbounded interrupt wait (#9117, #9074, #9108, #9109).
- **Worker startup**: Refresh existing Codex policies, repair scratch permissions, preserve GitHub CLI configuration reads and accept worktrees with local settings (#9114, #9104, #9106, #9059).
- **Neo conversations**: Render full publications, copy whole messages as Markdown, keep settled question previews readable and distinguish generated notices (#9048, #9094, #9099, #9101).
- **Operations**: Accept common input variants, advertise schema-derived call shapes and keep worker operation catalogs scoped (#8856, #9030, #9047).
- **Desktop delivery**: Deliver through the owning Codex Desktop instance and retain the full handoff window during slow ownership discovery (#9006, #9057).
- **Local work**: Allow worker Unix sockets, keep worker sandboxing optional and default it off, preserve safe Neo home writes and explicit consent for standing rules (#9022, #9024, #9018, #8877).
- **Browser reconnect**: Resume a suspended web client when it becomes visible again (#9023).
- **Verification**: Support an isolated mock API port while retaining checks for helpers that use fixed ports (#9066).


## [0.49.0] - 2026-10-26

### Added

- **Session tools**: Save tool choices and apply them consistently to current and new SDK sessions (#8881, #8819).
- **Phone setup**: Guide device pairing from Settings (#8640).
- **Kimi models**: Add K3.1 Pro and Highspeed with region-aware availability (#8635).
- **Coding settings**: Configure repository policy and explicitly add or remove watched repositories from Settings (#8588, #8610).
- **Work feed**: Limit an instance's feed to sessions it started (#8604).
- **Neo settings**: List muted sessions and unmute them individually (#8590).
- **Document previews**: Show file tabs and retain preview workspace navigation state (#8583, #8586, #8595).
- **Coding verification**: Admit recorded manual merges through the existing completion gates (#8484).

### Changed

- **Database writes**: Route live SDK message writers through the database gateway (#8570).

### Fixed

- **Model discovery**: Keep cold SDK startup within bounded parallel discovery, return healthy providers when another stalls, and let browser model lists wait for discovery (#8930).
- **Neo chat**: Keep the scrolled-up view stable and hide system-forwarded worker messages from the human conversation (#8927, #8922).
- **SDK startup**: Start sessions without inheriting auto mode, and allow workers to run isolated local test servers (#8923, #8925).
- **Desktop delivery**: Queue Codex work even when Desktop ownership is temporarily unavailable (#8879).
- **New-user sessions**: Resolve model targets with thinking effort, keep non-coding work in one visible folder, and isolate automatic project discovery (#8617, #8621, #8620).
- **Tools panel**: Show the tools observed in the current SDK query (#8636, #8641).
- **Neo work**: Deliver worker milestones and card answers reliably; keep Waiting on you cards first with stable ordering (#8843, #8834, #8911).
- **File previews**: Preserve preview and draft context and allow explicit non-sensitive attachment paths (#8801, #8811, #8883).
- **Responsiveness**: Move queued work, native feed, GitHub poll, mailbox and settings writes to the database writer, reclaim stale jobs, and keep slow WebSocket clients connected (#8898, #8868, #8905, #8871, #8931, #8921, #8917, #8882).
- **Coding ledger**: Reduce review-query overhead, scan fairly across quota failures, and diagnose stale approved PR observations (#8861, #8893, #8906).
- **Worker isolation**: Enforce the prepared worker OS write sandbox (#8632).
- **Device pairing**: Restore `hyperneo pair` and `hyperneo devices` in compiled binaries and list both commands in help (#8615).
- **First start**: Download the Claude Code SDK without blocking the event loop, load embeddings in compiled binaries, and preserve explicit test mode in compiled entrypoints (#8599, #8601, #8612).
- **Browser security**: Refuse cross-site WebSocket upgrades and mutating HTTP requests (#8594).
- **Neo cards**: Link reply notices to their question cards and preserve the human turn context (#8584, #8603).
- **Neo model menu**: Restore model and thinking choices on the Neo page (#8587).
- **Desktop delivery**: Match direct and retried messages to the receiver's current permission mode (#8577, #8592).
- **Coding events**: Keep PR events across restarts and log skipped unowned events (#8598).
- **Repository watches**: Start with no watched repositories and require explicit enrolment (#8608).
- **Prepared Claude workers**: Persist native Edit/Write denies for the main checkout and sibling clones while allowing the worker's own clone; unlisted outside directories still require the next OS-sandbox slice (#8606).

## [0.48.0] - 2026-10-24

This release includes the features and fixes since v0.46.0, including the unpublished v0.47.0, v0.47.1 and v0.47.2 changes below. Those earlier tags remain unchanged.

### Added

- **Settings**: Manage Neo standing rules one by one and choose default thinking beside the default model (#8563, #8561).
- **Focused discussions**: Prepare fresh sessions, retain source-session links on cards and asks, and record settled outcomes (#8424, #8471, #8473, #8480).
- **Documents**: Attach complete PR-head files and dock previews beside Neo (#8454, #8459).
- **Coding verification**: Configure stage actors and review bots, prepare pinned checkouts, record verification facts, and require assigned QA smoke (#8442, #8512, #8522, #8529, #8431, #8474, #8468).
- **Chat notices**: Publish notices for Neo card question replies (#8547).
- **Ledger health**: Persist coverage health, deliver notices, and publish daily dropped-work counts (#8492, #8494, #8504, #8441).

### Changed

- **Database writes**: Expand guarded and awaited gateway writes across sessions, messages, search, task runtime, coding ledgers and delivery; switch space-task writes to the gateway (#8382, #8349, #8350, #8367, #8447, #8450, #8548, #8550).
- **Permission controls**: Show the configured Claude worker permission mode and the SDK mode's actual name (#8564, #8556).

### Fixed

- **Compiled startup**: Embed worker entrypoints and resolve encoded Windows virtual paths, with a native Windows smoke check required before merge (#8528, #8540, #8572).
- **Coding notifications**: Restore PR lifecycle notifications, persist merged-PR owner delivery intent, and reconcile polling coverage (#8544, #8573, #8535).
- **Desktop delivery**: Recover stale wake helpers and keep sent Claude messages pending rather than relaying them again (#8566, #8555).
- **Preview rendering**: Match Markdown previews to assistant typography (#8571).
- **Todo completion**: Refuse to finish a todo while its card remains unanswered (#8552).
- **Worker documents**: Register artifacts from a Claude worker's own checkout (#8562).
- **SDK startup**: Bound startup permit holds and await remaining live message writers (#8500, #8508).

## [0.47.2] - 2026-10-24

v0.47.1 was held before publication to include the coding-pack notification fix. This release includes the v0.47.1 and v0.47.0 changes below; neither earlier tag was published.

### Fixed

- **Coding notifications**: Restore PR lifecycle notifications (#8544).
- **GitHub observations**: Reconcile polling coverage (#8535).
- **Space tasks**: Fence reopen-from-terminal updates against the status that was read (#8537).
- **Builds**: Align dev-push compilation with the release worker entrypoints (#8540).

### Changed

- **Database writes**: Record agent child processes and Neo session messages through the database gateway (#8538, #8545).

## [0.47.1] - 2026-10-24

Patch release: v0.47.0 did not reach npm or GitHub Releases because compiled binaries could not load their worker modules. This release includes the v0.47.0 changes below.

### Added

- **Coding workspaces**: Prepare pinned actor checkouts for coding work (#8522).

### Changed

- **Database writes**: Route post-approval and task-agent task writes, operation refusals, Claude inbox routes and Neo session-watch state through their database lanes (#8517, #8521, #8516, #8524, #8527).
- **Delivery persistence**: Extract mailbox failure transitions and consolidate session-delivery teardown persistence (#8519, #8526).

### Fixed

- **Compiled binaries**: Embed JavaScript worker entrypoints for database gateway, embedding and event-loop workers, with a compiled startup smoke check (#8528).

## [0.47.0] - 2026-10-24

### Added

- **Focused discussions**: Prepare a fresh session, open its source from question cards, keep the session link on the ask, and record a settled decision while execution remains tracked (#8424, #8471, #8473, #8480).
- **Documents**: Attach complete PR-head files through the coding pack and dock web previews beside Neo (#8454, #8459).
- **Coding verification**: Record review and QA stage facts, use the configured review bot, require assigned QA smoke for completion, and prepare recorded manual merges (#8431, #8442, #8474, #8468).
- **Ledger health**: Persist starvation and reconciliation coverage health, deliver coverage notices, and publish daily dropped-work counts (#8492, #8494, #8504, #8441).

### Changed

- **Database writes**: Expand awaited database paths for guarded session writes, SDK messages, search, task runtime, coding ledgers and the Claude Desktop outbox (#8382, #8349, #8350, #8367, #8406, #8413, #8447, #8450, #8508).
- **SDK storage**: Extract bounded legacy SDK column-backfill chunks (#8510).
- **GitHub observations**: Share readiness and review-thread facts across consumers and overlapping poll cycles (#8366, #8423, #8439, #8462, #8470, #8476, #8479).

### Fixed

- **SDK startup**: Bound startup permit holds so a slow launch cannot starve other sessions (#8500).
- **Delivery**: Preserve queued Claude Desktop work and accepted session-event receipts, replay terminal events, and discover unrecorded subscribed PR closures (#8460, #8483, #8486, #8488, #8490).
- **Session controls**: Default prepared Claude Desktop sessions to the configured worker permission mode, launch current Anthropic models with 1M context, and list registered adapters in unknown-adapter errors (#8387, #8437, #8503).
- **Neo work**: Require todo references for dispatch, allow same-worker delivery channels, and remind Neo about stalled asks (#8430, #8453, #8436).
- **GitHub reads**: Ignore expired successful quota readings and accept extra file metadata in PR previews (#8507, #8498).

## [0.46.0] - 2026-10-23

### Added

- **Neo work**: Goals, schedules and fact-driven todo completion; dispatch-bound worker results and report-only relays for silent worker turns (#8263).
- **Document previews**: Registered documents open from Neo replies and question cards without pasting their contents into the conversation (#8392).
- **Model controls**: Ordered primary/fallback preferences, per-model auto-compaction, and live model/thinking changes for Anthropic, GLM, DeepSeek and Kimi (#7950, #8303, #8340, #8364).
- **Diagnostics**: SQLite contention timing and opt-in event-loop profiles identify slow phases and worker SQL (#7967, #8377).

### Changed

- **Network default**: The daemon now listens on `127.0.0.1` by default. Direct LAN clients, including iOS and another daemon, must set `--host 0.0.0.0`, `HOST=0.0.0.0`, or a specific LAN address. This reduces accidental exposure; reachable-peer authentication remains tracked separately (#8393, #7975).
- **Database gateway**: Job-queue claims, settlements and WebSocket authentication reads use the gateway; table-change notifications are replayed after worker writes (#8300, #8299, #8348). The sessions-writer switch is not part of this release.
- **Neo UI**: Expandable todo rows, model-switch disclosures, and a connection-settings drawer aligned with iOS (#8345, #8336, #8395).

### Fixed

- **Codex delivery**: Desktop ownership is acquired before unloaded-thread delivery, with bounded owner discovery and visible refusal instead of a competing background writer while Desktop is running (#8370, #8384).
- **Claude Desktop**: Prepared work is woken through Desktop (#8274).
- **Neo inputs**: Interrupted inputs recover with fresh SDK attempt identities (#8388).
- **Model preferences**: Refused or deferred primary-model restores preserve the fallback model's thinking level (#7973).
- **Responsiveness**: Batched Neo snapshots and card eligibility reads, asynchronous worktree resolution, and explicit SQLite worker closure reduce main-loop stalls (#7944, #7947, #7967, #7986).
- **Storage/runtime**: Stale SDK message indexes retire on upgrade, and missing embedding runtime/model assets recover automatically (#8376, #8379).

## [0.45.2] - 2026-10-18

### Fixed

- **Neo routing**: The route model id is sent without the Claude Code CLI's `[1m]` tag, which the HTTP API rejected with 400 so every message fell back to the Inbox; a failed route call now logs the model and the response body (#7500).
- **Drivers**: An idle Claude session is opened before a send, and Claude engine version pins are gone, so an SDK upgrade no longer makes sessions unknown (#7502).

### Added

- **Neo**: A reply can reference a whole work card (`replyTo` kind `ask`) (#7504).

## [0.45.1] - 2026-10-18

Patch release: v0.45.0 never reached npm because its Intel Mac (darwin-x64) builds failed.

### Fixed

- **Release**: onnxruntime-node 1.24 ships no darwin-x64 binding, so Intel Mac builds leave the binding out. Agent-memory embeddings are unavailable there and log why; the rest of the daemon runs.

## [0.45.0] - 2026-10-18

275 commits since v0.44.1. Headline families: Neo moves from cards and ask items to asks, todos and questions; quote replies that go to the session that owns the thread; a localized Neo web UI; owner-verified Claude inbox delivery; and provider keys kept out of sessions and test daemons.

### Added

- **Neo asks, todos and questions**: New ask, todo, question and pack-fact tables replace cards and ask items (#7331, #7333, #7335, #7339, #7353); todos start in their sessions, continue, retry and close, and settle from their reports (#7343, #7345); questions come in yesno, choice, reply and start kinds and can be retired or replaced (#7335, #7448); packs own their todo tables and checks (#7339).
- **Quote replies**: A reply to a question, todo or message records its answer and goes to the session that owns it (#7337, #7391, #7400); the daemon stores a snapshot of the quoted message, and the web shows it as a quote block above the reply (#7487, #7489).
- **Neo web**: Asks render as one todo list with typed questions (#7349); the Neo page, ask card, todo statuses and composer follow the saved language setting (#7463, #7468, #7469, #7472, #7475); replies fold with inline … more / …less (#7481); code blocks and expanded details have copy buttons (#7492, #7497); a graded thinking bulb shows the thinking level (#7484); Open actions show the session's logo (#7454).
- **Neo routing**: The routing model takes a thinking level and ordered fallbacks (#7453, #7466); the routing log and Settings show why a route failed (#7041, #7047, #7461); a default Neo session takes the root's chores at startup (#7385).
- **Drivers**: Claude CLI inbox transport with owner-verified submission, status and replies (#7259, #7292, #7294, #7296, #7300, #7314); owned session inputs queue through the mailbox and can be withdrawn (#7273, #7279, #7290); opt-in Claude Desktop mods control (#7358 to #7372).
- **Daemon**: An OAP stdio client (#7480); fresh databases start from the v0.41.0 baseline (#7238).

### Changed

- **Neo**: Every Neo session has the same powers, messages route straight to the owning session, and forwarding can repeat (#7381, #7390); notes and tool results state facts while behavior lives in the system prompt (#7115, #7124, #7126, #7128); the old card and scene UI is gone (#7356).
- **Drivers**: The per-message Claude relay and the headless resume fallback are deleted (#7315, #7271).

### Fixed

- **Neo PRs**: A PR belongs only to the todo whose dispatch it answers (#7437, #7456); each PR event is relayed once per session and never for merged PRs or old heads (#7477); approved PRs, with or without CI, are relayed to their session (#7445).
- **Neo todos**: A session ending its turn doesn't finish its todo (#7408); every todo and open ask has something moving it (#7407); ask status is derived from todo facts (#7328).
- **Credentials**: Provider API keys stay out of session subprocess environments (#7398, #7439); a test daemon can neither load the human's Claude Code login nor overwrite stored provider keys (#7430, #7474); a rejected provider key stops retrying and tells the human once (#7433).
- **Providers**: GPT-6 models list their 1.05M context window, and every model the CLI's /model picker shows is listed (#7427, #7435, #7444).
- **Web**: The Neo chat stays at the bottom during first load (#7446); collapsed messages clip at a line boundary (#7483).

## [0.44.1] - 2026-10-15

Patch release: v0.44.0 never reached npm because its Windows build failed.

### Fixed

- **Release**: Binaries build without a shell, so the Windows build receives the commit define and the release can publish (#7008).
- **Neo**: Facts are read before publishing, and a wrong fact goes through correction (#6999); a refused change to a closed answer tells Neo to end the turn (#7004); a waiting human message ends a turn whose answer is already out (#7005); a human message decides its own turn's reply language (#7009).

### Added

- **Neo**: Every Neo turn states the reply language of the human message it answers (#6995); an ask with nothing running offers Drop and says Neo will propose again, shown on its card in the web (#7001, #7006).

## [0.44.0] - 2026-10-15

357 commits since v0.43.0. Headline families: one Neo conversation every Neo session can see and fix, daemon-detected notification triggers and derived ask and card views, work admission with dependencies and outcome checks, projects keyed by repository identity with merge and reorganize, driver input and configuration receipts, and network-outage and restart resilience for turns.

### Added

- **Neo conversation**: Every Neo session sees the whole public conversation; Neo edits a reply's wording in place or publishes one correction that answers the request, whichever session wrote it; every reply goes through one publication path, and a later input on the same trigger replaces its message in place; a message's first answer is final, with no placeholders and no self-edit loops; quote replies; photo previews that load in full on scroll; each message shows received, queued, working, answered or failed.
- **Neo triggers and views**: The daemon detects notification triggers and wakes Neo, and Neo publishes only on one; the daemon derives each ask's and card's view (phase, PR verdict, human actions, last checked, what a blocked card waits for); summarized settled asks load in full when expanded.
- **Neo work**: Work admission for start, adoption, approval, retry and recovery; `dependsOn` with dependency wakes; staged plans with bound outcomes and required outcome checks; a small pool of long-lived workers with load-aware dispatch; restart recovery reconciles each hand-off; the daemon mints request keys, project ids and correction ids.
- **Neo projects**: Projects carry their repository identity, are mirrored from workspaces as nested avatars, and are merged by reorganize (which asks once when unsure); cross-project requests route by factual ownership; project history is read from the repository; GitHub pull requests and issues can be listed by time window.
- **Neo packs**: A life-admin pack joins coding; coding cards prepare fresh checkouts, attribute their branch, and start dependents only from a base containing the prerequisite's merge.
- **Drivers**: HyperNeo, Space, Claude Desktop and Codex starts and sends return input receipts with exchange evidence; durable start-configuration receipts confirm model and reasoning effort; Codex model catalog selection; HyperNeo projects gain folders linked by git history.
- **Web**: Neo header and settings drawer, live-ask summary above the composer, session notices as one-line rows with Mute and Open, edited and corrected reply labels, and a message context menu.
- **Daemon**: A silent model request is cut and retried; a network outage pauses the turn instead of failing it; a turn cut off by a restart resumes; event-loop stalls sample stacks; `state.global.snapshot` reports the build commit.

### Changed

- **Neo**: A tiered tool rule replaces Neo's Bash allowlist; an approved ask's work stops on no progress instead of after 20 continues; routine CI and review progress no longer wakes Neo; snapshots stay within Neo's tool budget and answer "unchanged" on repeat reads.
- **Performance**: Driver listings read Claude Code folders off the event loop, reuse the last Copilot listing while refreshing, and query other daemons in parallel; `neo.open` returns before work discovery.

### Fixed

- **Neo**: A holder's reply can be fixed once root has received it; an ask with nothing running says so; "recently" means up to now; a restart-recovery note continues the cut-off turn's ask and trigger; one request becomes one ask; each pull request belongs to the card whose session made it; cards stop following past their doneWhen.
- **Agent and providers**: A process exit after a turn's result is not a crash; bridges answer non-streaming Messages requests; the selected Codex model runs; model requests are capped at 15 minutes.
- **External events**: Subscribed pull requests are always checked for conflicts, reviews and reactions; self-echo filtering survives restarts and cache expiry; the check-run poller scans every row.
- **Daemon and tasks**: Large databases are copied for migration backups; a rate-limit cooldown cut off by a restart resumes; a blocked task no longer cascades to its dependents.

## [0.43.0] - 2026-10-10

260 commits since v0.42.0. Headline families: Neo asks with done-when checklists that Neo, the daemon, and the human tick, approve-once asks that start their cards under a shared continue budget, Neo packs (core prompt plus a per-ask pack, starting with coding), pull request and issue awareness on asks and cards, direct-task dependency and stop hardening, and adaptive thinking levels.

### Added

- **Neo asks**: Every request opens an ask with its done definition, its cards filed under it, and a settle step that stops live work when it ends; done-when checklists Neo ticks with evidence, the daemon ticks for merged pull requests, and the human edits, ticks, or drops from the card; achieved requires every item met; approve an ask once and Neo starts its cards under one shared continue budget; asks waiting on you shown under Needs your attention; close an ask as done or dropped from its card.
- **Neo awareness**: Asks watch the pull requests and issues they name (including bare `#N` in one repo); cards track the PRs their session opened, coding card sessions subscribe to their PR's events, PR state names what blocks the merge, and the done check holds while CI runs; Neo is told when the human's own sessions need them, fail, or finish, and when a message to Neo was never delivered.
- **Neo packs**: A NeoPack contract and registry, the system prompt split into a domain-agnostic core plus the ask's pack, `neo.pack.read`, a pack enable setting with a file-pack loader, and coding moved into `neo/packs/coding`; a core evidence and done-check planner with `neo_work_checks` bookkeeping.
- **Neo work**: Neo learns while working (reuses precedent and saves standing rules, saying which it saved), finds where a request belongs with `work.find` before proposing, retries a failed hand-off on the same card, lets the user close any card as done or cancelled, reads and changes the default model, and sets one model and thinking preference for all its sessions; Neo-started Claude Code sessions go to the phone via Remote Control; Codex and HyperNeo work in a linked worktree runs in place.
- **Tasks**: A person can finish, cancel, or archive a task from any status; `task.start` accepts a kickoff note and the composer runs a not-started task with one; cancelling a direct task stops and blocks its running dependents; one status-change table shared by web and daemon.
- **Web**: One task page with the thread first; ask and work cards with full-width titles, a status chip, PR state, Retry from the daemon's retryable flag, and notices when Neo could not confirm or check a session; Neo's short reply with details one tap away; a swipe-in mobile work list.
- **Thinking and clients**: Low to Ultra thinking levels with a slider picker and adaptive thinking with effort for Claude models that support it; a user-only registry for companion clients; sessions outside a Space can subscribe to external events.

### Changed

- **Performance**: Web global snapshots omit the unused session inventory, health session totals read the maintained `session_counters` row, metadata-only deltas keep the sessions array, and review-summary patches are batched into one diff per range.
- **Sessions**: User sessions left in retired rooms are archived on upgrade (migration 319); nothing is deleted.

### Fixed

- **Neo**: Cards follow their session until it finishes or stops and stop following once a newer card lands there; sent work settles once its message lands, including in busy sessions; waiting asks are re-asked once when the human next writes and reopen when the human answers the work session; old failures are re-checked before repeating; asks admitted behind a running turn keep their place; voice keeps the draft visible and its height.
- **Tasks**: Dependents settle the same way however a task ends, and one failing dependent no longer stops the rest; dead direct start and outcome jobs recover; expected-status and Space slot checks happen inside the status writes; typed rejections for approve, reject, reopen, and handoff-blocked retry.
- **Drivers and daemon**: Claude hand-offs report an expired CLI login, Remote Control failures are logged, Codex threads that asked the user read as needs-you, provider credentials stay off the SDK command line, a gone provider fails a delivery once, and new sessions skip an unavailable default model.
- **Web and desktop**: GlobalStore initialization is single-flight and retryable, archived tasks stay listed after reload, the hidden-page socket closes with an allowed code, and the desktop app gets past its startup splash; the file index honors gitignore matching and refreshes its rules.

### Removed

- **Dead code**: The task manager's own dependent settling and unused cancel cascade, task modules nothing imports, unused provider env mutators, the `workflow_run_artifact_cache` table, and the web EntityStore, no-op cleanup registration, and write-only message count.

## [0.42.0] - 2026-10-08

1149 commits since v0.41.0. Headline families: Neo as the conversational front door (routing, durable asks, work cards, and drivers that start and track work in HyperNeo sessions, Space tasks, Claude Code Desktop and Codex), the operations door (ADR 0006) replacing `call_action` and most Space action and RPC paths, durable direct (workflow-free) Space task execution, Space agents rebuilt around Space-owned templates with the coordinator and Space chat sessions removed, chat display modes with write-time task feeds, and connection/reconnect and iPhone keyboard reliability in the web UI.

### Added

- **Neo conversation**: Durable public asks with atomic composer intake, exact-once reload recovery of drafts and voice transcripts, and a sent-then-accepted receipt on each message; one working line above the composer while a reply is pending; replies, late replies, and work results tied back to the ask they answer, with reply language anchored per ask; consultation of persistent context holders with progress shown on the original ask, topic labels on holder replies, and a catch-up for main Neo; concern board scoped to human requests with live status tints and the app each handed-off item went to; scroll-to-bottom, newest-first paging, floating shell controls, mobile work detail, and a Charcoal & Apricot palette with the new HyperNeo mark.
- **Neo routing**: Asks routed by what they refer to over a routing log, to a confident holder before main Neo, with a small-model tie-break when two holders are close; structured JSON route decisions with the full ask kept in the log; main Neo can correct a misrouted ask so the router learns; routing model and timeout (default 15 s) chosen in a Neo settings section; Neo and its holders run in a Neo project created at daemon start.
- **Neo work and drivers**: `work.find`, `work.read`, `work.start`, `work.send`, `work.status`, and `work.stop` across HyperNeo sessions, Space tasks and agents, Claude Code Desktop sessions, and Codex Desktop threads, plus discovery of Copilot CLI and OpenCode sessions over ACP; work started in a git repo always gets its own worktree, and `work.start` can create a new project folder; work cards carry a goal and a `doneWhen` list, idle work (including work sent to an existing session) is checked against it, `neo.work.continue` runs within a per-card budget, Neo is told once when work needs the user or stalls for 20 minutes, Claude Code Desktop work with Remote Control on gets a claude.ai link, and Neo and the user can withdraw proposed or queued work.
- **Work index**: Full-text plus on-device vector search over HyperNeo, Claude Code, and Codex conversations fused per chat with snippets, ordered by score across attached daemons, with timed embedding backfill and bounded replies that flag when more exists.
- **Remote daemons**: A human-facing door for attaching a remote daemon, attached daemons remembered across restarts, and `message.send`, `work.find`, and `work.send` forwarded to sessions on attached daemons with the original sender preserved.
- **Operations door**: One `invoke` tool on every SDK session plus `operation.invoke` over RPC with caller identity derived at each door, policy admission, a per-session listing of only the operations the caller may use, and operation names as a typed union; operations for tasks (`task.get`/`list` with paging, ordering, and Space fields, `task.create`/`update`/`transition`/`approve`/`reject`/`archive`/`members.list`), goals, agents and templates, Forge evidence and scopes, schedules, external events, node topology, workflows, artifacts, audit, `space.list`/`space.get`, session runtime settings, and `message.status`.
- **Direct Space tasks**: Workflow-free tasks run as durable direct attempts with persisted start requests, frozen kickoff intents reconciled on startup and Space resume, verified stops, durable retry on rejection, and a Run action in the task pane; each runs in its own git worktree.
- **Session clones**: `session.clone.spawn` and `session.clone.return` with clones nested under their parent chat or agent, a Return to parent action, clones based on the parent branch, and cascade-or-flatten confirmation (including unpushed clone commits) when archiving or deleting a parent.
- **Chat display modes**: Full, Compact (the new default), and Minimal views backed by a thin message feed and trigger-maintained per-message flags; tool output sent to the browser capped at 16 KB with the full result on demand; per-code-block copy buttons, markdown images, a zoom/pan Mermaid viewer, and full-size Read image previews.
- **Web UI**: Right-column session inspector replacing the info popover, session actions in a chat header menu, thinking-level ring pickers and a sandbox toggle on the New Chat page, default model picked in Models from every available model, unified settings theme with editable built-in agent templates, and composer paste previews that survive view switches.
- **Space agents**: Agents page led by instances with templates as a list, editing of description, status, autonomy, tools, setting sources, model pool, and per-pool-entry thinking level, active reminder counts, and the agent chat at `/space/:id/agent/:handle`; the Space sidebar lists agents instead of sessions; a starting agent offered on space creation; leftover ad-hoc Space sessions convert into agents that own them.
- **Providers and auth**: Thinking levels for GitHub Copilot models that support reasoning effort, Claude subscription OAuth login for the Anthropic provider, OpenCode Go as a provider with gateway catalog metadata, dynamic Codex model discovery for ChatGPT subscription auth, and an Exa MCP web-search fallback for providers without native web tools.
- **Distribution and operations**: Standalone `hyperneod` daemon binary for macOS and Linux, a windows-x64 CLI binary and Tauri desktop target, a sweep of SDK child processes orphaned by an unclean daemon death, session progress recorded from TodoWrite and Task calls, and a bounded daemon inventory snapshot.

### Changed

- **Space model**: Agent templates are owned per Space with a composite key, Space-scoped version counters, ownership backfilled through an attribution ladder, and workflow import copying referenced templates into the destination Space; workflow runs resolve templates from a pinned snapshot rather than the live table; `worker.coder` renamed `worker.swe`; Space Manager seeded by default.
- **Sessions in Spaces**: Sessions are no longer created inside a Space, and Space membership is derived rather than read from a maintained list; an agent's primary session cannot be archived or deleted and is retired with its agent.
- **Connection behaviour**: A dead socket is detected within 25 s, the app keeps reconnecting while visible and waits quietly while offline, the banner waits 2 s, shows one notice at a time, and retries on tap, returning to the tab no longer forces a reconnect, open Space channels are rejoined, and a diverged transcript is detected and repaired.
- **Defaults**: The global sandbox default is now off; GitHub PR and check state are fetched only on open and manual refresh; the event-loop watchdog reports a stall instead of killing the daemon and waits for startup to finish.
- **Performance**: Task thread, active-turn, and file-pin feeds read from write-time `task_message_rows`; cached markdown rendering, stable message map identities across deltas, and new indexes for task listing, message deliveries, UUID prefixes, and external event deliveries.

### Fixed

- **Neo**: Return on touch keyboards inserts a newline instead of sending, iOS no longer zooms into the composer, Send stays available on mobile, photo-only messages render, small-talk replies appear, scratch work is never started, holders that cannot run are never routed to, and finished handed-off work leaves In progress.
- **Web**: The app shell tracks the iPhone keyboard and visual viewport without panning, deep links follow the URL, subagent rows survive reconnect recovery, background agents and compactions show running or done instead of Ready or Stopped, chat follows content by scroll position, and slow or hung providers no longer hold the model picker.
- **Tasks and Space runtime**: Stale transitions guarded by expected status and run id, review orphans resolvable by a human, agents kept off the approved-to-done edge, agent approvals recorded as agent, blocked runs escalated once, pending deliveries re-armed after rate limits, rate-limit escalation retained across restarts, repeated 429 restarts circuit-broken, active work stopped before a Space is deleted, and non-git workspaces refused up front.
- **Sessions and providers**: New sessions never get an arbitrary model, rejected stored config fields are no longer honoured, `message.send` rejects unknown, archived, or ended sessions, a gone provider is reported plainly instead of retried, stored Anthropic credentials win over discovered ones, pasted OAuth tokens refresh on failure, reserved built-in MCP server names are rejected, and stdio servers saved without args attach.

### Removed

- **Legacy dispatch**: The `call_action` dispatcher, legacy Space MCP servers, Space actions shadowed by operations, and roughly 100 dead RPC methods across `config.*`, `settings.*`, `evolution.*`, `space.*`, `spaceTask.*`, `spaceWorkflowRun.*`, `state.*`, and the v1 `spaceAgent.*` routes.
- **Space concepts**: The coordinator and space-agent concepts with their routing and fallbacks, Space chat sessions, the ad-hoc member role and default-agent privilege tier, template and agent reference-protection guards, template re-apply, the global template API, and the legacy task-agent session type.
- **Rooms and UI**: The room tier from MCP enablement, GitHub room routing, and room task repositories; the Space sessions page, the autoscroll toggle, the sidebar connection dot, the unmounted actor-message feed, and Neo's scratch work path and legacy reply format.

## [0.41.0] - 2026-09-08

91 commits since v0.40.0. Headline families: completion of the prompt-mailbox handoff migration across all delivery lanes, retirement of the legacy `space_agents` model in favor of agent templates, boot rehydration/ghost-session hardening, and Space run-tick/admission reconciliation fixes.

### Added

- **Mailbox delivery lanes**: Deferred-replay scheduler with defer holds, cancellation returning deleted payloads, failure materialization, and claim fences for retry/activate transactions; per-session ordering preserved across mailbox and direct prompt lanes; mailbox content extended for images and references; job-queue settlement queries and inject settlement pipeline for the mailbox lane; mailbox worker prompt lifecycle contracts.
- **Agent templates**: `labels` field on agent templates with the Agents pane merged template library grouped by label; template form model-pool editor; tools, subscriptions, and reminders seeded when instantiating from a template; stored workflow slot references migrated to `templateKey`; template resolution and spawn characterization pins.
- **Space runtime**: `createSpace` orchestration pipeline and `spaceWorkflowRunTick` pipeline with recovery pins; task status reconciled on every run activation; per-space workspace cap raised from 8 to 128; SDK lifecycle signal instrumentation; event-loop watchdog that kills wedged daemons and bounds hung shutdowns.
- **Session resolution**: Agent delivery session resolver; `session_state_changed:idle` as the single turn-end authority.

### Changed

- **Mailbox handoff migration**: All prompt delivery lanes — space-agent injector (M-1), TAM inject + router delivery (M-2), chat `message.send`, external events, nag probes, goal wake, task messaging, and `send_message_to_task` — now resolve sessions through `ensureSession` and deliver via the mailbox handoff; the blocking `awaitDeliveryConsumption` chain and the old prompt-mailbox-handoff wrapper were deleted (D3).
- **Boot rehydration**: Idle ghost sessions stay dormant on startup and ghost replay is deferred from startup; prompts deliver before on-demand worker resume; digest replay no longer blocks reconciliation.
- **ADR 0004 revised**: Decide-owning hybrid and result-arm gates; `decisionRun`/`stagedRun` deprecated.

### Fixed

- Event-loop starvation on accumulated DB state; worker admission denied for blocked tasks; open tasks reconciled on blocked recovery; dead routed post-approval workers made replaceable; task-message inject bound to its manager; deferred-replay re-arm fenced against stale handler claims; inbox settlement and nag probes reconciled with mailbox admissions; legacy prompt shape tolerated in outbox content checks; Vite WS proxy derived from daemon URL; desktop daemon readiness polling.

### Removed

- Legacy `space_agents` and assignment tables (D6) with LiveQuery agent joins migrated to the unified agent model; `space_agent_inbox` queue path (D2) and `space_agent_inbox_messages` table (D3); pending-agent-message repository and flush paths; seeded worker presets as agents on space creation; unbound `worker.general`/`worker.planner` templates and seven long-horizon built-in templates; mailbox spawn and bridge stubs.

## [0.40.0] - 2026-09-05

904 commits since v0.39.5. Headline families: mailbox ingestion redesign, session resolution and Space agent unification, agent templates, workflow/Space runtime hardening, and provider/model updates.

### Added

- **Mailbox ingestion redesign**: Typed mailbox addresses and durable mailbox entries with validation, parsing, handoff, settlement, and TTL expiry; hold/defer delivery modes; long-horizon inbox delivery unified on mailbox-backed session discovery, rehydration, and creation.
- **Session resolution and Space agent unification**: Lifecycle-aware agent/session target resolution and provisioning; Space agents unified under the long-horizon agent model with the `spaceAgent.*` RPC/event namespace and the web Agents pane; non-Space sessions resolve as read-only Space viewers.
- **Agent templates**: Persistent Space agent templates with schema migration, repository, CRUD RPCs, and web store; workflow nodes select `templateKey` resolved by the daemon; model, model-pool, tools, and settings-source editors plus a reapply-template action.
- **Workflow runtime hardening**: Durable workflow definition versions and external-event subscriptions; runtime-agnostic spawn seam and universal-read dispatcher; Coder-Only default workflow for unpinned tasks; workflow dead-loop detection.
- **Session delivery hardening**: Session FIFO delivery, ensure-session/worker admission pipelines, stuck-initialization delivery refusal, per-call wait caps, stale queue recovery, model-switch duplicate-delivery prevention, and recoverable provider auto-reset/retry.
- **Provider and model updates**: Model discovery for DeepSeek, GLM/Z.ai, Kimi, MiniMax, Ollama, OpenRouter, and ACP with persisted cache and reconciliation, force refresh, curated-first last-good fallback, and failure diagnostics; GPT-5.6 Codex, Kimi K3 256K with vision and granular thinking levels, and GLM-5.3 Flash catalog routing; restored Copilot SDK embedded startup and dynamic model listing.

### Changed

- **Model curation**: Curation gates enforced at session/model-service boundaries; provider-settings refresh and error handling improved.

### Removed

- **CodeGraph MCP integration**: Removed unused artifacts (orphaned DB already deleted and `.mcp.json` entry already absent); benchmark scripts and reports retained for historical reference.
- Legacy Space agent manager and repository, template sync/drift plumbing, message-delivery V2/defer machinery, turn/steer roles, and the Plan & Decompose workflow.

## [0.39.5] - 2026-07-04

### Changed

- **npm publishing**: Restored platform-specific optional dependencies to the `@hyperneo/cli-*` scope now that the packages have been manually published and Trusted Publishing for `lsm/HyperNeo` is configured. The install package remains `hyperneo`.
- **Desktop release assets**: Renamed desktop installer filenames from `Kai_*` to `HyperNeo_*` to match the HyperNeo rebrand.

## [0.39.4] - 2026-07-04

### Changed

- **npm publishing**: Kept the main install package as `hyperneo` but routed platform optional dependencies back to the existing `@neokai/cli-*` scope while the `@hyperneo` npm scope Trusted Publishing configuration is finalized. Users install with `npm install -g hyperneo` and run `hyperneo`.

## [0.39.3] - 2026-07-04

### Changed

- **npm publishing**: Restored the HyperNeo npm package names now that the `@hyperneo` npm organization and Trusted Publishing are configured. The install package is `hyperneo` and platform packages are `@hyperneo/cli-*`. The CLI binary remains `hyperneo`.

### Fixed

- **Repository URLs**: Updated package repository URLs from `github.com/lsm/neokai` to `github.com/lsm/HyperNeo` after the repository rename.

## [0.39.2] - 2026-07-03

### Fixed

- **npm publishing**: Reverted the main npm package name from `hyperneo` to `neokai` so v0.39.2 can publish using the existing `neokai` package and Trusted Publishing configuration. The CLI binary remains `hyperneo` and HyperNeo branding is unchanged; only the `npm install -g` package name is `neokai` for now.

## [0.39.1] - 2026-07-03

### Fixed

- **npm publishing**: Reverted CLI platform package scope from `@hyperneo/cli-*` to `@neokai/cli-*` so v0.39.1 can publish using the existing npm scope and Trusted Publishing configuration. The user-facing package name (`hyperneo`), CLI binary (`hyperneo`), and HyperNeo branding are unchanged.

## [0.39.0] - 2026-07-03

Project-wide rebrand from NeoKai to HyperNeo: packages, imports, environment variables, data directory, CLI binary, and npm packages renamed. Space runtime PR-event subscription hardened across three fixes, worker agent tool profiles aligned with runtime inheritance, provider logos branded in the model picker and composer pill, and Kimi/OpenAI bridge resilience improved. 15 commits since v0.38.0.

### Added

- **HyperNeo rebrand**: NeoKai renamed to HyperNeo across packages, imports, env vars, data dir, CLI binary (`hyperneo`), npm packages, and user-facing docs
- **Provider branding**: Brand logos added to model picker and composer pill
- **Inline session rename**: Chat and space sessions can be renamed inline
- **Forge diagnostics**: Result-artifact gap detector in episode generation

### Changed

- **Worker tool profiles**: Aligned with runtime inheritance semantics
- **OpenAI bridge logging**: Capped 4xx log noise, histogram metrics, skipped body summary for quota/auth errors
- **Desktop description**: Updated sidecar description from neokai to HyperNeo

### Fixed

- **Space runtime PR-event subscriptions**: Stopped clearing auto-subscription on non-terminal unblock; no longer terminally drops PR events linked to a run; registers auto-subscription during `in_progress` and hardens pause-cache lifecycle
- **Kimi prompt-too-long**: Enabled SDK native auto-compact; detects `blocking_limit` prompt-too-long result
- **Web UI**: Space task composer no longer restores deleted text; `useAutoScroll` latch resets on context switch via `resetKey`

## [0.38.0] - 2026-06-28

ACP query runner activation with provider registration and MCP tool proxying, Kimi provider hardened with local bridge for 262k context and multi-region support, Codex SDK aliasing removed in favor of real model IDs, workflow hooks migrated from gate-poll loops with event-driven gate evaluation, external GitHub event system expanded with PR/check-run/reaction polling and per-node subscriptions, Forge friction-digest evidence capture, Space runtime auto-continue on terminal errors, and provider resilience improvements (5xx/overloaded retry, auto-compact on prompt-too-long). 115 commits since v0.37.0.

### Added

- **ACP query runner activation**: ACP provider registration, query runner activation, message polish and config option switching, Space MCP tool proxying for ACP, Space session MCP tools
- **Kimi provider multi-region support**: Region selection (China vs Global), local bridge routing for 262k context window, context reserve buffer matching Kimi's ~32k max output, HyperNeo compaction fallback for both regions, prompt-too-long detection in user-message stderr with recovery, official Claude Code config alignment
- **Workflow hooks system**: Built-in workflows migrated to hooks; gate-poll runtime loops retired; event-driven gate evaluation for blocked runs; workflow hook UI exposure; hook events rendered in chat (roster-only in task threads); PR-ready gates migrated to send_message hooks
- **External event expansions**: `get_external_event` MCP tool for on-demand raw event fetch; `subscribe_pr_events` node-agent tool; worker nodes auto-subscribe to PR events on `pr_url`; PR event subscription contract step; GitHub reply/resolve handle capture in event normalizer; GitHub PR reaction polling for review approvals; check-run failure polling delivered to PR workers; GitHub polling interval setting with rate-limit-aware polling and gate-hook retry; PAT storage in keychain with token/polling config UI
- **Forge friction digest**: Repeated tool-use errors broken with `conversation_friction` evidence; `verification_triage` evidence after repeated verification failures; friction digest for repeated tool failures; existing lessons and proposals fed into episode judge prompt; artifact selection diagnostics in episode preflight; scope lessons ranked by task relevance before prompt injection
- **Space runtime improvements**: Auto-continue on terminal error results; terminal result errors surfaced inline in MinimalThreadFeed; reviewer merge conflicts routed to coder (not human); rate-limit cooldown and re-auth banners in task thread; external events delivered to review runs and idle node subscribers; activation pending flush guarded with run deliverability check; pending event deliveries flushed when a worker node activates; lean external event essence injected; review thread workflow contracts updated
- **Provider resilience**: Bounded 5xx/overloaded retry path in query-runner with backoff; auto-compact + continue on 'prompt is too long' overflow; circuit breaker prompt-too-long regex broadened for bare Kimi error; HTTP 529 mapped to `overloaded_error` in all provider bridges; body-embedded/mid-stream provider errors normalized (GLM); GLM 1305 overload classified as retryable via `isRetryableProviderError`; OpenAI Chat bridge `chat_template_kwargs` injection
- **UI/UX**: Running tool indicators (border, live task progress); task status persisted in roster; whole content column as image drop zone; red error bubble for assistant error messages; API retries shown in minimal roster; hook events rendered in chat; compact boundaries rendered in task threads; worker agents shown in space config; worker agent configure tab restored
- **Credentials**: `DatabaseCredentialStore` fallback when macOS Keychain unavailable; keychain error UX with encrypted file fallback for screen/SSH
- **Agent SDK**: Claude Agent SDK upgraded from 0.2.141 to 0.3.179; agent-memory embedding model prefetched on daemon startup
- **GLM-5.2 context support**: New GLM model with aligned context window display and compaction
- **SDK system-message rendering matrix**: Complete coverage (render 5, hide 9, conditional 2)
- **Event-driven external delivery**: Pending external event deliveries persisted for inactive workers; pending delivery queue retention bounded; GitHub comment poll watermarks seeded; PR metadata deduped on head sha (not updated_at)

### Changed

- **Codex SDK aliasing removed**: Real Codex model IDs used instead of Anthropic SDK aliases; stable Codex bridge key across OAuth token refresh; GPT-5.5 context routing test coverage
- **Kimi/Codex compaction**: SDK compaction used for Kimi and Codex; SDK compaction trigger fixed for provider contexts; context metadata resolved from SDK model
- **Worker tool profiles**: Made permissive to reduce false denials
- **Persistent thinking/api_retry**: Stopped persisting `thinking_tokens` deltas; `api_retry` messages persisted; api_retry/thinking_tokens/task_notification rendered roster-only in minimal feed; retry folding aligned in minimal thread feed; background task notifications folded onto tool cards; task_notification folded onto the tool card; hidden subtype SQL filters narrowed
- **Codex bridge diagnostics**: 4xx request bodies logged; tool output stringified; reasoning 400s self-healed

### Fixed

- **Kimi 1M → 200K fallback**: Stripped trailing `[1m]` suffixes from GLM model IDs to prevent compaction-threshold collapse
- **Provider env precedence**: Corrected env precedence between provider-stored and process env
- **Codex OAuth probe**: Correct validation flow
- **Provider test connection**: Now actually verifies API credentials instead of returning a false positive
- **Context window display**: Aligned for GLM/Kimi with compaction thresholds
- **Daemon startup regression**: Fixed startup path broken by earlier refactor
- **SDK message visibility performance**: No transcript scan on session open
- **Task-agent thinking token counts**: Correct accounting
- **OpenAI Chat bridge**: Guarded catch-block `send()` against closed controller
- **Reviewer gh api review-body contract**: Forbade `-f body=@-` form
- **Worker session supersession**: Activation flush guards against superseded worker sessions
- **Concurrent flush**: Guarded against double-dispatching persisted deliveries
- **Codex bot login matcher**: Corrected with cycle-anchored gate timeout
- **Synthetic user messages**: Toolbar now shows on synthetic user messages
- **Terminal results**: Input unlocked after terminal results
- **Bash task notification folding**: Test coverage added
- **GLM strip suffix**: All trailing `[1m]` suffixes stripped from GLM model IDs

## [0.37.0] - 2026-06-09

ACP protocol client with query adapter and message translator, runtime hook engine with MCP action integration, ACP protocol type definitions with JSON-RPC stdio transport, workflow hook schema storage with validation and persistence, separation of worker and long-horizon agent types, provider context window fix for non-native models, and terminology sweep with boundary tests. 7 commits since v0.36.0.

### Added

- **ACP client + query adapter + message translator**: Implemented ACP protocol client with lifecycle management (initialize, authenticate, createSession, sendPrompt, cancel, close), server-to-client request delegation, streaming chunk accumulation into SDK messages, and query-contract adapter with interrupt and close support
- **Runtime hook engine and MCP action integration**: Hook executor with sandboxed script execution using Bun.spawn, restricted env, credential stripping, timeout SIGKILL, and bounded stdout capture. Extended workflow hook types for runtime with submit_for_approval and approve_task methods
- **ACP protocol types + JSON-RPC stdio transport**: Added ACP (Agent Client Protocol) JSON-RPC 2.0 type definitions covering initialization, authentication, session lifecycle, content blocks, tool calls, permission requests, file system operations, and MCP server configurations
- **Workflow hook schema storage**: Typed hook definitions, validation, persistence, and per-run hook state storage so workflow hooks can be introduced without removing legacy gates. Includes export/import round-trip support and runtime bounds enforcement
- **Separate worker and long-horizon agents**: Worker agents and long-horizon agents are now distinct agent types with separate lifecycle management

### Changed

- **Terminology sweep**: Replaced "custom agent" / "SpaceAgent ID" with "worker agent" / "long-horizon agent" across tool descriptions, comments, and user-facing labels. Added boundary design doc with developer guidance

### Fixed

- **Prefer provider metadata context window for non-native providers**: Non-Anthropic providers (GLM, Kimi, Ollama, MiniMax, custom endpoints) now use their own model metadata contextWindow instead of the SDK's assumed capacity. Only Anthropic and Anthropic Copilot continue to trust SDK-reported values by default
- Fixed legacy long-horizon migration test to use the correct migration function (runMigration155) and added wrong-ID validation tests for goal/scope/reminder tools rejecting worker-only agent IDs

## [0.36.0] - 2026-06-02

Auto-fetch model list from custom endpoints, refresh models on provider changes, Forge completed-task automation and task-result backfill, Codex auth reliability fixes, long-horizon event subscription rehydration, agent event subscription UI, external event delivery log UI, auto-configure GitHub webhooks for spaces, and mobile Space tab fixes. 18 commits since v0.35.0.

### Added

- **Auto-fetch model list from custom endpoints**: Custom OpenAI-compatible endpoints now expose their available models via `/v1/models` discovery. Fetched models are merged into the unified provider registry with real-time UI updates
- **Refresh model list immediately when providers change**: Adding, updating, or removing a provider triggers an immediate model-list refresh so the UI stays in sync without manual reload
- **Forge completed-task automation**: Server-side automation triggers for completed Forge tasks, enabling cross-scope evidence capture and downstream goal progression
- **Forge task-result backfill**: Terminal task transitions now backfill `task.result` from `reportedSummary` when the result field is empty, ensuring downstream workflow nodes receive actionable output
- **Codex review bot opt-in per workflow node**: The Codex review bot check is now configurable per workflow node rather than globally enforced
- **Long-horizon event subscription rehydration**: Event subscriptions for long-horizon agents are now rehydrated across daemon restarts
- **Agent event subscription UI**: New settings UI for managing agent event subscriptions
- **External event delivery log UI**: New UI for viewing external event delivery logs and subscription status
- **Auto-configure GitHub webhooks for spaces**: Spaces can now auto-configure GitHub webhooks for push, PR, and issue events, with repository discovery and webhook status UI

### Fixed

- **Codex auth stale token refresh**: When OAuth token refresh fails definitively (invalid/revoked token), credentials are now cleared and the user is prompted to re-authenticate instead of receiving repeated 401s
- **Codex provider re-add after removal**: Built-in providers can now be re-added after deletion; `registerBuiltInProvider` restores the live registry entry on login and sync
- **Codex logout flow**: ProviderCredentialManager no longer mutates `auth_type` on logout, so the Login button remains visible after sign-out
- **Forward reasoning_content from OpenAI Chat Completions bridge**: The OpenAI Chat Completions bridge now correctly forwards `reasoning_content` through the response stream
- **Propagate thinking config to Codex bridge via side-channel**: Thinking configuration is now correctly propagated to the Codex bridge through a dedicated side-channel
- **Include reasoning.summary_text in OpenAI Responses bridge**: The OpenAI Responses bridge now forwards `reasoning.summary_text` so reasoning summaries appear in the UI
- **Disable SDK auto-compaction for non-Anthropic models**: SDK message auto-compaction is now disabled for non-Anthropic providers, preventing context loss on custom endpoints
- **Space ad-hoc session refresh spinning on slug URLs**: Space ad-hoc session refresh no longer spins indefinitely when navigating via slug-based URLs
- **Task thread loading after reconnect**: Task message threads now correctly resume loading after a WebSocket reconnect
- **Mobile Space tab highlighting**: Bottom tab bar on mobile now highlights the active Space tab correctly

## [0.35.0] - 2026-05-29

Unified provider registry with CRUD RPCs and credential store, rich markdown rendering with KaTeX and Mermaid, persisted Space agent handles, compacted Space workflow prompts, unified Providers settings UI, Codex thumbs-up review gate, test-quality audit, and composer draft race fix. 10 commits since v0.34.0.

### Added

- **Unified provider registry**: Full CRUD RPCs for providers (`providers.list`, `.get`, `.create`, `.update`, `.delete`, `.setDefault`, `.test`, `.healthCheck`), reactive DB repository, and startup migration from env vars and auth files
- **Provider credential store**: Keychain-backed storage on macOS with AES-256-GCM SQLite fallback, OAuth refresh scheduler, and `ProviderCredentialManager` for high-level credential operations
- **Unified Providers settings UI**: Replaces split Providers + Custom Endpoints with single view — provider rows with badges, health checks, OAuth flows, and `AddProviderModal` for quick-add of 9 built-in providers
- **Rich markdown rendering**: Migrated from marked to unified/remark/rehype with lazy KaTeX math, lazy Mermaid diagram rendering, GFM, line breaks, and syntax highlighting
- **Persisted Space agent handles**: Space agents now have persistent, user-configurable handles with reserved-name protection, DB-backed actor routing, and slug-based URL navigation
- **Codex thumbs-up review gate**: Review workflow now requires `codex[bot]` +1 reaction before QA review gate opens, with 10-minute timeout warning path
- **Test-quality audit**: Added `scripts/check-test-quality.ts` to CI which flags dead mock assertions and describe-scope mismatches via TypeScript AST analysis

### Changed

- **Compacted Space workflow prompts**: Centralized reviewer and QA contracts, trimmed coordinator and task prompts, and reduced dynamic activation context bloat without changing workflow semantics
- Old `?tab=custom-endpoints` settings URL redirects to `?tab=providers`

### Fixed

- Composer no longer restores draft content after send due to stale `onInput` race against `clearDraft()`
- Daemon startup no longer hangs on macOS when no Keychain entry exists and no TTY is available — falls back to encrypted SQLite credential store
- Slug-based Space navigation preserves canonical state and resolves agent detail routes correctly

## [0.34.0] - 2026-05-28

Forge proposal evidence, validation-only workflow completion, flaky test retry policy, long-horizon agent lifecycle coverage, task result capture fallback fixes, prompt builder token-cost audit, provider compatibility fixes, Copilot SDK binary bundling fix, workflow agent session titles, DB schema parity CI check, daemon unit test shard rebalance, and gate space task RPC handler test coverage. 13 commits since v0.33.0.

### Added

- **Forge proposal evidence**: Cross-post completed task evidence back to the originating Forge scope when proposal-created tasks run under a different scope
- **Validation-only workflow completion**: Added validation-only mode for workflow completion, allowing tasks to complete without running full execution
- **Long-horizon agent lifecycle coverage**: Added tests for long-horizon Space agent lifecycle behavior
- **Prompt builder token-cost audit**: Audited prompt builder token costs for workflow/runtime prompts
- **DB schema parity CI check**: Added CI check to ensure DB schema files stay in sync with migrations
- **Gate space task RPC handler test coverage**: Added test coverage for gate space task RPC handlers

### Changed

- **Flaky test retry policy**: Added retry policy for flaky tests
- **Stabilized SpaceGoals component test**: Reduced flakiness in the SpaceGoals UI component test
- **Rebalanced daemon unit test shards**: Rebalanced daemon unit test shards for better CI parallelism
- Workflow agent sessions now get clearer session titles

### Fixed

- Task result capture now has a fallback for missing or malformed result data
- Provider compatibility gaps were fixed
- Copilot SDK binary bundling issue was fixed

## [0.33.0] - 2026-05-26

Spaces home command center, recurring goal progress visibility, Forge trace diagnostics coverage, and graph tooling evaluation. 4 commits since v0.32.0.

### Added

- **Spaces home command center**: Spaces home now includes command-center updates, mobile navigation, and task tab routing
- **Forge trace diagnostics coverage**: Clean scoped task traces now assert no-friction diagnostic capture and conversation-friction analysis enqueueing
- **Graph tooling evaluation**: Benchmarked CodeGraph, code-review-graph, Graphify, and baseline exploration against task planning workflows

### Changed

- Recurring goals now hide progress bars and percentages, showing activity and metrics instead

## [0.32.0] - 2026-05-25

Goal/Forge automation triggers, Space session promotion, daemon log evidence capture, dynamic agent reply target fixes, and compressed agent output evaluation. 6 commits since v0.31.0.

### Added

- **Goal/Forge automation triggers**: Server-side triggers for completed-task thresholds, self-nag schedules, and external event subscriptions
- **Space session promotion**: Promote recent Space session context into long-horizon agent profiles through the agent editor
- **Daemon log evidence capture**: Structured daemon warning, error, crash, and uncaught exception events now feed Forge evidence
- **Compressed agent output evaluation**: Documented Caveman-style compressed output primitives and rollout considerations

### Changed

- Repository formatting switched from tabs to spaces

### Fixed

- Dynamic inter-agent message footers now show actual sender names and reply targets

## [0.31.0] - 2026-05-23

Long-horizon Space agents, Forge task dependencies, workflow gate validation, and Forge evidence fixes. 15 commits since v0.30.0.

### Added

- **Long-horizon Space agents**: Persistent agent instances with templates, lifecycle management, and MCP server attachment
- **Agent management tools**: MCP tools for creating, listing, and managing Space agent instances
- **Long-horizon agent templates**: Pre-built templates for common agent patterns (coder, reviewer, QA, etc.)
- **Forge task dependencies**: Support creating Forge tasks with dependency relationships, blocking execution until deps resolve
- **Workflow gate writer validation**: Validate that only authorized node agents can write to workflow gates

### Changed

- Space Agent UI renamed to Agents for clarity
- Space agent idle status messages suppressed to reduce noise
- QA workflow now discovers and injects QA.md context into node prompts
- Agents automatically stop when a new dependency blocks their current task

### Fixed

- Forge trace evidence capture on task completion now persists correctly
- Guard Forge task result artifact capture against missing or malformed data

## [0.30.0] - 2026-05-22

Forge evidence reliability, mobile Goal/Forge navigation, and workflow result propagation. 4 commits since v0.29.0.

### Added

- **Forge evidence preflight**: Score task results, workflow artifacts, metric snapshots, concrete outcomes, and manual-note-only risk before episode judging
- **Forge trace evidence**: Capture trace-derived task evidence from persisted SDK message/tool spans with friction clustering

### Changed

- Goal and Forge views now use mobile-friendly navigation and list-or-detail panes on small screens
- Workflow completion now propagates result artifact summaries into task results and reported summaries

### Fixed

- Preserve existing task results while filling missing workflow outcome fields
- Improve Forge evidence capture coverage for completed scoped tasks

## [0.29.0] - 2026-05-21

Forge self-evolution system, actor messaging UI, and memory consolidation. 20 commits since v0.28.0.

### Added

- **Forge episode judge**: LLM-powered episode evaluation from scope evidence
- **Forge scope UI foundation**: Frontend scaffolding for browsing evolution scopes, evidence, and episodes
- **Forge evolution scope APIs**: Backend CRUD for scopes, evidence, metric snapshots, and lessons
- **Forge proposal task creation**: Convert Forge proposals into real SpaceTasks
- **Forge judge model selector**: Choose which model judges episodes per scope
- **Forge space agent tools**: MCP tools for agents to interact with Forge (scopes, evidence, episodes, lessons)
- **Scoped Forge lessons**: Inject active lessons from evolution scopes into agent prompts
- **Forge rollup**: Accepted episodes roll metrics and summaries into linked recurring goals
- **Memory consolidation job**: Background job to compress and deduplicate agent memories
- **Actor messaging UI projections**: Frontend views for actor-targeted messages
- **Forge review follow-ups**: Structured follow-up actions after episode review

### Changed

- Space MCP session policy centralized for consistent tool attachment
- Forge evidence metadata included in episode judge prompts

### Fixed

- Review approval gate writer authorization
- Coding with QA workflow gate transitions
- Message search FTS write optimization (batched for lower I/O)
- Forge dogfood loop test hardening

## [0.28.0] - 2026-05-20

Space agent infrastructure, external event system, and semantic memory search. 19 commits since v0.27.1.

### Added

- **Space goals UI**: Frontend for Space-native goal tracking
- **Dynamic external event subscriptions**: Agents subscribe to GitHub/webhook events at runtime via MCP tools
- **External event source settings UI**: Configure event sources (GitHub repos, topics) in the Space settings panel
- **External event backpressure**: Rate-limiting and queue depth controls for external event ingestion
- **Hybrid semantic memory search**: Agents recall context via combined keyword + vector search
- **Long-term Space agent inbox**: Persistent event queue for Space agents across sessions
- **Space actor registry adapter**: Unified actor model for Space members and agents
- **Space messaging resolver facade**: Actor-targeted message routing abstraction
- **Space folder browse button**: Quick-access button to browse Space folders

### Changed

- Space messaging tools now wrap around actor targets instead of raw session IDs
- Routine task events no longer pollute Space chat channels
- Steer and queue controls polished for better usability
- Legacy Space GitHub service removed (replaced by dynamic subscription system)

### Fixed

- GitHub external event topic format corrected
- Worker session Space MCP reattach after disconnect
- Agent slot event interest cap prevents unbounded subscription growth
- Message search indexing constrained to prevent runaway index size
- Transformers web backend loading failure

## [0.27.1] - 2026-05-18

### Fixed

- Removed AppImage from Linux desktop release (unreliable linuxdeploy bundling); deb and rpm remain

## [0.27.0] - 2026-05-18

A major release adding full-text message search, custom OpenAI-compatible endpoints, persistent agent memory, Space-native goals, and signed desktop release artifacts. 8 commits since v0.26.0.

### Added

- **Full-text message search**: FTS5-backed search across session messages with quick-open UI in command palette; highlighted snippets; cross-session search; task title indexing
- **Custom OpenAI-compatible endpoints**: User-defined endpoints (LM Studio, vLLM, LiteLLM) with embedded Anthropic↔OpenAI bridge; tool_calls streaming; vision/thinking/reasoning_effort support; loopback binding; baseUrl normalisation; settings panel with presets
- **Persistent agent memory**: Agents retain memory across sessions
- **Space-native goal backend**: Goals reimplemented on Space infrastructure; rolling state (summary, progress, metrics, nextSteps); autoTriggerNext; goal-task-schedule linkage; MCP tools for agents; append-only event history
- **Generic messaging contracts**: Unified messaging abstractions
- **Signed macOS desktop release artifacts**: CI produces signed desktop builds for macOS
- **Linux desktop release artifacts**: Unsigned Linux desktop builds in CI

## [0.26.0] - 2026-05-17

A major release with a full Codex-style /sessions UI redesign, command palette, Space actor communication model, and node-level post-approval routing. 10 commits since v0.25.0.

### Added

- **Codex-style /sessions redesign**: Borderless session sidebar with project grouping, collapsible projects, inline archive action, empty-state landing with "What should we build?" composer, project/worktree/branch selectors, lighter sidebar with dark content contrast, resizable right panel with git info/chat info/review diff
- **Command palette (Cmd+K)**: Global fuzzy-search command palette with action registry, keyboard shortcuts, and Settings ▸ Shortcuts panel
- **Space actor communication model**: Designed communication model for Space actors
- **Node-level post-approval routes**: Per-node post-approval routing in workflow canvas; preserved in built-in templates
- **Edit task description mid-flight**: User-facing inline task description editing
- **git.branches RPC**: Git context for folder paths (branches, dirty state, current branch)

### Changed

- **Remove global Neo agent surface**: Centralized agent surface removed
- **Remove built-in task-agent LLM helper from workflows**: Simplified workflow prompting
- **Remove inbox surface**: Inbox UI removed

### Fixed

- **Provider model tagging**: Stop tagging foreign SDK model IDs as anthropic
- **MCP guard**: Deterministic MCP guard for Space member sessions before query start
- **Tool results**: Show error message for failed Edit/Read/Write tool results in web UI

## [0.25.0] - 2026-05-16

A release adding 429 auto-recovery, SDK binary warmup, GitHub external event extension, hook card redesign, and fixing node-agent MCP tools in eager-spawn sessions. 5 commits since v0.24.0.

### Added

- **429 retry exhaustion detection + auto-recovery**: RateLimitWatchdog detects exhausted SDK retries, schedules auto-retry after 10-minute cooldown (up to 3 cycles); frontend countdown banner with retry-now/cancel; cancels on new user message
- **SDK binary warmup**: Download SDK CLI at daemon startup (after server bind); non-fatal on failure; guards concurrent warmup and early shutdown
- **GitHub external event extension**: Full wiring of extension manager, routes, RPC handlers, lifecycle hooks; legacy polling preserved; per-space config persistence
- **Hook response card redesign**: Collapsible card matching ToolResultCard; default collapsed; slate color scheme; error indicator for non-zero exits

### Fixed

- **Node-agent MCP tools in eager-spawn sessions**: `isWorkflowSubSession` now matches `:agent:` IDs; `attachSpaceToolsToMemberSession` skips eager-spawn sessions; workflow MCP tools force-loaded with `alwaysLoad: true` to bypass SDK tool-search deferral
- **429 recovery edge cases**: Case-insensitive rate-limit matching; exclude 402/quota errors; guard cooldown on null message; cancel watchdog on reset/restart; await async state writes

## [0.24.0] - 2026-05-15

A release adding runtime anti-stuck recovery, external event delivery, reply routing, gate-open caching, and replacing the embedded SDK CLI with runtime download. 20 commits since v0.23.0.

### Added

- **Runtime anti-stuck recovery**: Layer 1 detection for alive-but-silent workflow node agents; nudge before session restart; preserves idle incomplete executions
- **External event delivery**: Wire workflow runtime external events through extension management; GitHub event extension extraction; workflow topic subscription trie; event interest schema
- **Reply routing**: Task/node agent replies route back to originating session (not always space:chat); in-memory registry with XML footer for cross-restart durability; TTL purge
- **Gate-open caching**: Skip re-evaluation on every message once gate is open; cyclic channels exempt; cache evicted on run completion and archive
- **Configurable task concurrency**: Per-space task concurrency limits
- **MCP tools**: `publish_task` and `archive_task` for space agent and task agent
- **Space GitHub events**: Routed through external events pipeline

### Changed

- **SDK CLI**: Runtime auto-download with SHA-512 verification replaces 200 MB embedded binary; compiled binary drops from ~266 MB to ~66 MB
- **SDK upgrade**: `@anthropic-ai/claude-agent-sdk` 0.2.112 → 0.2.141
- **App events**: Routed through InternalEventBus

### Removed

- **Google provider support**: All Google provider code removed entirely

### Fixed

- **Auto-scroll**: Reset latch on navigation; direct scrollTop instead of scrollIntoView; re-pin after layout; observe markdown growth and container resize
- **Review gate**: Fix reset race condition
- **Task/node replies**: Route replies to originating session instead of always space:chat
- **Process cleanup**: Clean up agent subprocess groups
- **Dependencies**: Update Bun workspace dependencies and lockfile

## [0.23.0] - 2026-05-12

A release completing the InternalEventBus migration, adding space chat subagents, settings URL routing, and fixing task dependency enforcement and mobile Safari composer. 17 commits since v0.22.0.

### Added

- **Space chat subagents**: Enable read-only SDK subagents for Space Agent investigation while keeping file editing tools denied
- **Settings URL routing**: Settings tab selection preserved in URL for direct links and browser history
- **Scheduled task fire events**: Tests ensure scheduled task fires publish task and schedule update events

### Changed

- **InternalEventBus migration complete**: All session, agent, query, config, and Space events migrated from DaemonHub; NotificationSink removed; StateManager split into StateProjectionService + InternalEventBus subscribers; ClientEventBridge owns all client delivery; namespaceId replaces sessionId
- **Root test guard**: Block bare `bun test` from repo root to prevent unintended full-suite runs

### Fixed

- **Task dependencies**: Enforce dependencies on late `dependsOn` addition; auto-unblock dependents on completion; cascade events for all dependency state changes
- **iOS Safari composer**: Keep textarea visible during keyboard resize; avoid padding churn; freeze composer growth during keyboard input; restore pre-1836 resize timing
- **Post-approval merge**: Preserve branches after post-approval merge
- **Task composer**: Show live context usage instead of 0% fallback
- **Mobile**: Fix overflow in space task tabs; merge archived into Completed; handle legacy archived routes
- **Codex**: Use Codex context windows for auto-compaction instead of fixed 1M

## [0.22.0] - 2026-05-11

A release adding workflow handles, scheduled tasks, dead-loop detection, Channels/ClientEventGateway foundation, and major LiveQuery performance improvements. 24 commits since v0.21.0.

### Added

- **Workflow handles**: Short human-readable identifiers (e.g. `coding-with-qa`) as alternative to UUIDs; auto-generated from names with collision resolution; pinned on built-in templates; accepted by all MCP tools and RPC handlers
- **Scheduled and recurring tasks**: TaskSchedule support for one-shot and recurring task creation via UI and API
- **Dead-loop detection**: Bash dead loops detected via PostToolUse failure tracking (threshold=5 consecutive failures); SDK dead-loop detection via identical output fingerprinting
- **Task observability**: `update_task` MCP tool for space agent and task agent
- **Create Session and Create Task buttons** on Space pages
- **SpaceWorkflowSummary**: Lightweight workflow list with reduced payload size
- **ClientEventGateway and Channels foundation**: Extracted from StateManager for cleaner daemon-to-client event routing

### Changed

- **ClientEventBridge**: Extracted remaining StateManager forwarding (session, connection, config, error events) into dedicated bridge
- **TypedHub**: `publish` now awaits async handlers; adds `publishAsync`
- **External events**: Simplified architecture — removed task coupling

### Fixed

- **LiveQuery performance**: Index-targeted lookups for sdk_messages queries (4-400x speedup); materialised `parent_tool_use_id` column; server-side pagination for task list groups
- **Workflow runtime**: Gate data writes resolve agent-name targets to node-name channels; keep open tasks open when dependency fails; add `pr_url` field to review-posted-gate
- **Chat UX**: Sync textarea height before auto-scroll; remove double-compensation causing mobile Safari composer jump; keep composer visible above mobile Safari keyboard
- **Providers**: Set autoCompactWindow for non-native providers with large context windows

## [0.21.0] - 2026-05-08

A release adding image support across bridges and task threads, external event infrastructure, task observability tools, and significant idle performance improvements. 13 commits since v0.20.0.

### Added

- **Image attachments in task thread**: Composer images flow through space task message pipeline to SDK; server-side 5MB validation; preserved on send failure
- **OpenAI Responses bridge image forwarding**: Image content blocks translated to OpenAI input_image format with URL and base64 support
- **Task observability tools**: `list_tasks`, `get_task`, `list_audit_entries` MCP tools with audit trail
- **ExternalEvent schema and store**: Durable event lifecycle storage with dedup, retry, and per-subscription delivery state machine
- **InternalQueryBus facade**: Preserves Live Query boundary with semantic query interface
- **GLM-5V-Turbo model**: Vision-capable model added to GLM/Zhipu provider

### Changed

- **Migrate settings.updated event behind InternalEventBus**: Consistent event dispatch pattern
- **Replace task_thread_messages projection with derived columns**: Schema simplification
- **Remove legacy Codex app-server adapter**: Cleanup of unused code path

### Fixed

- **Plan & Decompose workflow**: Gate evaluation before activation; map-field deep-merge for gate data; atomic repository transactions; re-check gate after activation; archive guard before gate eval; corrected planner and reviewer prompts
- **Idle performance**: Stop session polling when agent is idle; remove broken queued-messages polling; scope task live-query invalidation; reduce file-index churn
- **Gemini**: Whitelist JSON Schema keywords in tool definitions instead of blacklist
- **Model cache**: Scope per-session cache invalidation keys

## [0.20.0] - 2026-05-06

A release adding configurable settingSources, OpenAI reasoning.effort support, workflow disable toggle, internal command/event buses, and removing the legacy Room feature entirely. 18 commits since v0.19.0.

### Added

- **Configurable settingSources**: Per-session, per-space, per-agent control over which settings files load (user, project, local); clear-override UI; round-trip through export/import
- **OpenAI reasoning.effort**: Granular thinking levels for anthropic-codex bridge; maps budget_tokens to reasoning.effort (low/medium/high/xhigh); multi-turn reasoning pass-through
- **InternalCommandBus**: Semantic daemon command facade
- **InternalEventBus**: Semantic daemon event facade
- **Disable workflows**: Ability to disable workflow execution per space
- **Target-aware task thread composer**: Per-agent model, thinking, and tools selection in the task thread composer

### Changed

- **Thinking level UI**: Renamed Auto→Off; added think24k; provider-aware options
- **CLAUDE.md**: Condensed from 422 to 158 lines

### Removed

- **Legacy Room feature**: Full removal including source code, migrations references, and web surfaces

### Fixed

- **Thinking**: Explicitly disable thinking when level is 'off' for thinking-capable providers
- **Tools**: Add missing tools to KNOWN_TOOLS and specialist agents; expose Task/Agent tools for non-Anthropic providers
- **Workflow**: Fix submit_for_approval state transition and prevent autonomy gate bypass
- **Gemini OAuth**: Fix redirect mismatch; refresh model cache on account changes with generation-guarded invalidation
- **Settings**: Make settingSources configurable so CLAUDE.md loads again

## [0.19.0] - 2026-05-05

A release adding Google Gemini OAuth, Kimi Moonshot provider, gate poll mechanism, configurable thinking levels, and node-to-Space-Agent messaging. 21 commits since v0.18.0.

### Added

- **Google Gemini OAuth provider**: Account rotation with UI management in provider settings
- **Kimi Moonshot provider**: OpenAI-compatible bridge with auth-secured localhost proxy
- **Gate poll mechanism**: Periodic script execution and node message injection for workflow nodes
- **Configurable thinking levels**: Per-agent thinking budget in space settings
- **Default model picker**: Space Settings and Task Agent editor now expose model selection
- **Node-to-Space-Agent messaging**: Workflow nodes can escalate to the built-in Space Agent with runtime envelopes and attribution
- **Mobile space navigation redesign**: Improved mobile layout for Spaces

### Changed

- **OpenAI bridge session routing refactor**: Cleaner session management for OpenAI-compatible providers
- **OpenRouter**: Use `/models/user` endpoint and filter system models
- **Mid-run gate poll config pickup**: Gate poll config changes take effect without restart

### Fixed

- **SDK**: Transcript usage rehydration sanitization for legacy JSONL
- **Gemini OAuth**: Default credentials so setup works without env vars
- **OpenAI**: Response usage normalization
- **Chat UX**: Composer stop button state; task thread refresh after reconnect
- **Gate poll**: PR comment notifications; rehydration after restart; template hash includes gate poll to prevent drift
- **Space Agent**: Gated peer discoverability and reachability when no injector configured

## [0.18.0] - 2026-05-03

A release adding Ollama provider support, Space GitHub PR ingestion, draft task status, and significant workflow and bridge reliability improvements. 37 commits since v0.17.0.

### Added

- **Ollama model providers**: Local model support with environment-based configuration
- **Space GitHub PR ingestion**: Poll and ingest GitHub PRs into Spaces with dedupe key normalization and cursor follow-ups
- **Native draft status for Space tasks**: Tasks can be created in draft state before activation
- **Workflow agent prompts**: Data-driven prompt templates for workflow agents
- **Provider model allowlists**: Applied on startup to gate available models

### Changed

- **Route overlay sends through task messaging**: Overlay messages flow through the task messaging pipeline
- **Cancel stale workflow node executions**: Timeout and cancel workflow nodes stuck in intermediate states
- **Recover stalled workflow handoffs after restart**: Workflow transitions resume properly across daemon restarts
- **Make agent_session_id write-once**: Prevents mutation issues on node_executions
- **Scope sdk_messages live-query invalidation**: Invalidation scoped per session to reduce churn
- **Reduce daemon live-query churn**: Optimize query refresh patterns
- **Improve large SDK thread performance**: Better handling of long conversation histories

### Removed

- **"Awaiting Approval" filter chip**: Removed from tasks Action tab; status filters are sufficient

### Fixed

- **Codex bridge**: Retry SDK API requests on transient connection errors; fix OpenRouter model allowlist filtering; fix OpenRouter model cache never refreshing; fix context window reporting for non-Codex models and increase chat limits
- **Workflow**: Fix restamp ID preservation; fix node respawn state tracking; fix queued workflow handoff recovery; fix runtime reverting manually reopened/resumed tasks back to Blocked; fix own-PR review handoffs; prevent coder agents from merging PRs; block unresolved PR conversations before merge
- **Agent resilience**: Guard idle node agents with last-message checks; fix Space Agent MCP recovery after resume; fix restart migration preserving agent prompts; fix stale compact summary carryover; fix autocompact buffer threshold mapping
- **Chat UX**: Fix chat autoscroll padding; fix MinimalThreadFeed active turn drift; graceful socket disconnection handling in UI
- **GitHub**: Fix Space GitHub polling cursor follow-ups; normalize Space GitHub dedupe keys
- **Review**: Fix review-posted gate URL extraction

## [0.17.0] - 2026-04-29

A major release adding the OpenAI Responses bridge and OpenRouter provider, retiring the Room feature, and hardening Codex bridge reliability and Space workflow resilience. 46 commits since v0.16.0.

### Added

- **OpenAI Responses bridge**: Full streaming Responses API support with continuation tracking, ChatGPT Codex endpoint compatibility, and per-session isolation
- **OpenRouter provider**: Anthropic-compatible provider with environment-based credentials, model discovery, and searchable model picker
- **Codex searchable model picker**: UI for browsing and selecting Codex models
- **Task numbers in space task headers**: Display task sequence numbers in the task view

### Changed

- **Runtime owns deterministic workflow routing**: Normal completion and post-approval dispatch moved to runtime; Task Agent contact reserved for escalation only
- **Workflow task recovery**: Reopen and resume actions route through runtime recovery so task, run, and node execution state move together
- **Restrict node agent MCP tools**: Remove space-agent-tools from workflow node sessions; mirror safe task creation through node-agent-tools
- **Enforce Space agent tool permissions**: Persist custom tool allow/deny lists into workflow node worker sessions

### Removed

- **Room feature retirement**: Deleted all Room E2E specs, unit tests, daemon online tests (~55k lines); retired active Room shared contracts, web surfaces, and runtime wiring; legacy schema preserved for DB compatibility
- **Brave Search MCP integration**: Removed entirely

### Fixed

- **Codex bridge**: Subprocess crash retry with session reservation; orphan tool continuation recovery with fail-forward; context window metadata for GPT-5.3/5.4/5.5 (272k); context usage normalization; MCP elicitation responses; ChatGPT Codex endpoint compatibility (store, max_output_tokens, previous_response_id); stale resume recovery with checkpoint fallback; first message after model switch
- **Space task thread scroll**: Mirror composer bottom inset into scroll padding so newest messages stay visible
- **Agent activation**: Activate node-agent sessions before message delivery; reset stale session references before spawn
- **Reviewer prompts**: Fix preset prompt reconciliation after daemon restart; rehydrate node-agent prompts on session restore
- **Workflow**: PR ready gate handoff validation with protected-branch support; reviewer follow-up after terminal action; hard reset agent sessions on reset
- **MCP**: Repair missing agent_session_id from sub-session id; ghost tool continuation rehydrate race
- **Message routing**: Fix type misclassification in unified thread view; mark timed-out queued messages as failed
- **Context windows**: Fix model context windows for Codex and Copilot; fix Codex context capacity display
- **Responses bridge**: Guard SSE controller lifecycle against aborted clients
- **SDK**: Disable Codex bridge SDK auto-compaction; fix stale SDK rewind resume recovery

## [0.16.0] - 2026-04-27

A release improving context usage reporting for Copilot/Codex bridges and fixing Space session rehydration and workflow prompt handling. 5 commits since v0.15.0.

### Added

- **Copilot context usage**: Consume Copilot SDK `session.usage_info` events in bridge stream; add `/v1/messages/count_tokens` and `/v1/models` endpoints
- **Codex context reporting**: Report non-zero Codex context estimates through the bridge; handle v2 nested token usage

### Fixed

- **Space MCP rehydration**: Restore Space-owned sessions attach live runtime MCP servers before replaying pending messages; propagate late MCP changes into active SDK queries
- **Post-approval workflow prompts**: Fix prompt routing after human approval in workflow execution
- **Overlay highlight**: Make overlay message highlight one-shot

## [0.15.0] - 2026-04-27

A stability release fixing session persistence, message routing, and provider bridge issues. 15 commits since v0.14.0.

### Fixed

- **Session persistence**: `AskUserQuestion` survives daemon restart; dead sessions cleaned up; in-process MCP servers preserved across runtime mutations
- **Message routing**: Guard sub-session MCP servers; prevent silent message drop; tighten matcher in task-composer target picker
- **Workflow execution**: Lazy-activate stranded executions; clickable not-started entries; skip redundant merge approval when human already approved
- **Provider bridges**: Fix Codex model routing + stub endpoints; normalize usage on BetaMessages to prevent SDK crash; fix usage.input_tokens crash on bridge providers; upgrade copilot-sdk; fix copilot early error handling
- **Space sessions**: Drop bogus sessionId filter from session.created/deleted subs; unify Active-tab filter between sidebar and tasks view

## [0.14.0] - 2026-04-24

A release introducing the Tauri desktop wrapper, server-derived active-turn tracking, and workflow definition improvements. 10 commits since v0.13.0.

### Added

- **`@neokai/desktop` Tauri wrapper**: Bundles daemon as sidecar for native desktop app
- **Server-derived active-turn roster**: Decoupled from compact feed for accurate per-agent turn tracking
- **Lazy workflow agent activation**: Agents activate on first message instead of at workflow start

### Changed

- Per-node timeouts moved from runtime constants into workflow definitions
- Removed all `report_result` references

### Fixed

- Space migrations made idempotent with foreign keys
- Reviewer terminal actions forbidden while P0–P3 findings are open
- Active-turn rail tracked per agent label
- Space task view polished (Codex)

### Dependencies

- Patch + minor bumps across the monorepo

## [0.13.0] - 2026-04-23

A major release replacing the completion-actions pipeline with workflow-declared post-approval routing, unifying the MCP/Tools modal, and hardening daemon restart resilience. 38 commits since v0.12.0.

### Added

#### Post-Approval Routing
- **`approved` task status**: New lifecycle stage between `review` and `done` for tasks whose end-node verdict is accepted but post-approval side effects are still in flight
- **`postApproval` workflow schema**: Workflows declare an optional post-approval route; runtime spawns the named agent on the `review/done → approved` boundary
- **`mark_complete` MCP tool**: Post-approval executor calls this to transition `approved → done` (or back to `blocked`)
- **Post-approval populated on built-in workflows** with enable flag

#### MCP & Tools
- **Per-session MCP override toggles** in Tool Modal
- **Unified session Tools modal**: Session-scoped with deferred toggles
- **Per-space MCP override UI** + import scanner for `.mcp.json`
- **Generalized MCP enablement** with `mcp_enablement` table + resolver
- **`.mcp.json` import** into `app_mcp_servers` (source + sourcePath tracking)
- **Runtime state in Tools modal** and MCP Servers settings
- **Preset agent drift detection and sync**

#### Frontend & UI
- **Minimal thread style exploration page**
- **Autocompact buffer visualization** on context usage indicator
- **Task dependency badges** in task list
- **Submit-for-Review UI unified** with agent `submit_for_approval`
- **Floating task pane tab pill** inside content area

### Removed

- **`completionActions` pipeline**: Types, schema column, `CompletionActionExecutor`, `approve_completion_action` tool, and completion-action constants removed (M104 migration)
- **Global MCP Servers page**: Removed; MCP config unified into per-space overrides
- **Legacy thread render mode** from `SpaceTaskUnifiedThread`
- **Artifacts header** and legacy MCP config code paths

### Changed

- Drop `completionActions` types, schema, and docs
- Delete completion-action pipeline + consolidate approval banners
- Remove legacy thread render mode; float SpaceTaskPane tab pill

### Fixed

- **Daemon restart**: Rehydrate sub-session MCP servers; recover stalled workflow runs; close restart race + stop wiping MCP on space_chat
- **Tasks in review/approved**: Treated as at-rest in `recoverSingleRun`
- **MCP servers**: Built-in skills wrapped as SDK plugins (`/playwright`, `fetch-mcp`); kill `.mcp.json` auto-load leak
- **Chat UX**: Scroll to bottom on cached-session re-mount; keep last message visible above floating composer; gate chat empty state on first messages snapshot
- **Channel cycles**: Reset counters on human touch
- **CI**: Stabilize flaky tests (workspace-history sort, web Suspense, Node imports)

## [0.12.0] - 2026-04-22

A release improving tool surface area and session resilience. 5 commits since v0.11.1.

### Added

- **Runtime MCP surface**: Sync-attach space tools to all member sessions; surface runtime MCP servers in Tool Modal
- **Standalone task dependencies**: `depends_on` parameter in `create_standalone_task` MCP tool

### Changed

- Remove global MCP Servers page; plan MCP unification

### Fixed

- Sessions only deleted/archived from UI actions (not agent)
- Task-agent `sdkSessionId` preserved across restart; sub-sessions eagerly spawned

## [0.11.1] - 2026-04-22

A patch release fixing session persistence and workflow fingerprint accuracy. 8 commits since v0.11.0.

### Changed

- Default `completionAutonomyLevel` set to 3; legacy `WorkflowEditor` removed
- Task status actions moved from inline bar to dropdown menu

### Fixed

- Ad-hoc space sessions now get `space-agent-tools` MCP via `session.created` event
- Task agent sessions preserved across daemon restart
- Workflow fingerprint expanded to include customPrompt, completionActions, and completionAutonomyLevel
- Lock file removed on process exit; WAL checkpointed on DB close

## [0.11.0] - 2026-04-22

A refinement release improving workflow reliability, artifact display, and communication resilience. 15 commits since v0.10.0.

### Added

**Space Workflow System**
- **Stacked PR task chain**: Plan & Decompose workflow generates ordered tasks with branch name, base branch, and dependency instructions for bottom-up PR chains
- **Data-driven artifact rendering**: Worktree commit display for artifacts
- **Unified save_artifact tool**: Consolidated `save`, `write_artifact`, and `report_result` into one tool
- **Clickable overview stat cards**: Navigate to tasks page from overview stats

**Frontend & UI**
- **Compact approval banners**: One-line + modal pattern replaces inline banners

### Fixed

- **Node-agent MCP tools**: Restored in workflow sessions after daemon restart; auto-resume idle sessions when messages are queued
- **Gate scripts**: Resolved from live templates instead of stale DB rows; startup drift warnings added
- **Communication**: `list_peers` shows topology peers; `send_message` queues for inactive nodes instead of failing
- **db-query MCP**: Exposed `space_sessions` and `sdk_messages` in space scope

## [0.10.0] - 2026-04-21

A focused release hardening the Space Workflow System for production use — autonomy enforcement, completion pipelines, workflow template sync, and significant UI polish. 76 commits since v0.9.0.

### Added

#### Space Workflow System
- **Stacked PR task chain**: Plan & Decompose Task Dispatcher embeds branch name, base branch, and dependency ordering instructions in each task description so downstream coders automatically produce a reviewable PR chain bottom-up from `dev`
- **Completion actions pipeline**: `script`, `instruction`, and `mcp_call` completion actions with audit trail, approval reason tracking, pause/resume flow, and `task_awaiting_approval` events
- **Autonomy-gated approvals**: Supervisor/semi-autonomous enforcement for workflow gates; "X of Y workflows autonomous" selector in SpaceSettings and SpaceOverview
- **Runtime controls**: Pause/resume lifecycle; Stop/Start runtime on overview page
- **Task dependency enforcement**: Cycle detection and failure cascade for dependent tasks
- **LLM-driven workflow selection**: Space chat agent auto-selects workflows for standalone tasks
- **Target any workflow node**: `send_message_to_task` auto-spawns and activates nodes across the workflow graph
- **Workflow template sync**: Drift detection with confirmation UI
- **Channel topology hardening**: Queue-until-active behavior; Task→Space escalation for unreachable targets
- **Workflow run artifacts**: Persisted artifacts per run with `GateArtifactsView` and `FileDiffView`
- **Reason-aware blocked tasks**: Blocked-task banner with gate approval UI and reason-based grouping
- **Approval audit trail**: `SpaceApprovalSource` tracking with `approvalReason` and thread events
- **Sessions page**: New Sessions list page and tab
- **Attention LiveQuery**: Action tab with reason-based grouping for tasks needing attention

#### Frontend & UI
- **URL-addressable Space views**: Overlay history, `/settings` route, slug-based routing
- **Redesigned SyntheticMessageBlock**: Markdown rendering, subtle card style, collapsible sections
- **Glass-style chat composer**: Multiline-aware bottom padding
- **Compact task thread**: Config-switchable compact renderer, cleaner agent headers, clickable hidden-message dividers
- **ThreadedChatComposer replaced with ChatComposer** in task view
- **Space chat agent**: Removed edit/write tools for cleaner agent boundaries

#### Performance
- **Background job queue + cache** for artifact git operations
- **Server-side slicing** of `spaceTaskMessages.byTask` for compact view

### Changed
- Replaced Full-Cycle with **Plan & Decompose** built-in workflow
- `report_result` now result-only; completion pipeline is sole status arbiter
- Split `report_result` into audit/approve/submit to end reviewer-loop premature completion
- Reorganized agent task message with injected runtime context
- Native `getContextUsage()` replacing `/context` text parsing
- Migration M86 early-return skips `pending_checkpoint_type` on pre-migrated DBs
- LiveQuery migration for ChatContainer + widened `space-agent-tools` to all Space sessions
- Lazy-load heavy deps, inline workspace selection in chat container, improve `/spaces` page UX

### Fixed

- **Reviewer loop**: Split report_result into audit/approve/submit to prevent premature completion; review-posted-gate falls back to PR comments when formal review is blocked
- **Space communication**: Keep node-agent sessions reachable until task is archived; allow communication until task is archived; @mention routing includes idle agents
- **Space workflow**: Persist `completionActions` and backfill workflow template tracking; gate banners only show after activation
- **Sessions**: Resume SDK sessions across workspace/worktree path changes; session error layout and retry button
- **Runtime**: Node-agent injection invariant + agent-callable restore; model switch stability
- **Mobile/iOS**: Compact Task Agent node on mobile canvas; standardize panel header heights and fix mobile Safari bottom gap
- **Copilot**: Call `client.start()` before caching CopilotClient

### CI

- E2E removed from all automatic CI triggers (workflow_dispatch only)
- Run lint/unit/online tests on push to dev
- Remove broken Microsoft apt repos before `apt-get update`

## [0.9.0] - 2026-04-20

A major release introducing the **Space Workflow System** — a multi-agent orchestration platform with visual workflow editing, channel-based routing, approval gates, and autonomy levels. ~1,145 commits since v0.8.0.

### Added

#### Space Workflow System
- **Visual workflow editor**: Drag-and-drop canvas with DAG auto-layout, zoom/pan controls, multi-select, node/edge config panels, per-slot agent overrides, and SVG edge rendering
- **Channel + Gate topology**: Separated `WorkflowChannel` (routing) and `Gate` (policy) types; unified `channels` column; gate scripts with restricted execution env; gate label/color/script-indicator UI
- **Built-in workflows**: Coding, Coding+QA, Research, Review-Only, and Plan & Decompose (replacing Full-Cycle); workflow template sync with drift detection and confirmation UI
- **LLM-driven workflow selection**: Space chat agent auto-selects workflows for standalone tasks; `suggest_workflow` MCP tool; configurable per-space tiebreaker
- **Task Agent**: First-class node with `send_message`, `list_reachable_agents`, `list_group_members`, `report_done`, `idle`/`save`/auto-gate-write primitives; worktree isolation via `SpaceWorktreeManager`; peer communication tools for node agents
- **Approval gates**: Backend RPCs, canvas/thread inline approval UI, reason-based blocked-task banner, audit trail with `SpaceApprovalSource` tracking
- **Parallel node execution**: Shared gates enable parallel agent runs; iteration detection and capping in `WorkflowExecutor`; cyclic channel support
- **Workflow run artifacts**: Persisted artifacts per run with `GateArtifactsView` and `FileDiffView`
- **Runtime pause/resume**: Lifecycle controls on space overview; Stop/Start runtime button; force-stop stale session groups
- **Autonomy levels**: `supervised` vs `semi_autonomous` per workflow; "X of Y workflows autonomous" selector; autonomy-gated approvals
- **Coding Workflow V2**: Coder↔Reviewer loop hardening with PR-posted review comments and verification; explorer/fact-checker/tester sub-agents for planner, coder, and reviewer roles
- **Completion actions pipeline**: `script`, `instruction`, and `mcp_call` completion actions with audit trail, approval reason tracking, pause/resume flow, and `task_awaiting_approval` events
- **Space Sessions page**: New Sessions list page and tab; full-width task view with agent session navigation; slug-based URL routing; numeric per-space task IDs

#### Neo Agent
- Side-panel AI assistant with `Cmd+J` shortcut, slide-out panel with Chat, Activity, and Confirmation UI
- Query tools (rooms, spaces, workflows, goals, tasks, skills, MCP servers) and action tools (config, messaging, space/workflow, goal/task, Undo)
- Security tier system, `MessageOrigin` tracking, `ViaNeoIndicator` badge, signal-based `NeoStore` with LiveQuery
- Neo settings section and online conversation flow tests

#### Missions (Goal V2)
- **Measurable missions**: Structured metrics with adaptive replanning; metric history time-series
- **Recurring missions**: Cron scheduling with execution identity, manual trigger, and recovery
- **Semi-autonomous mode** for coder/general tasks
- Mission detail page with header, status sidebar, and main content sections; type-specific creation and detail views; "Goal" → "Mission" UI terminology rename

#### Skills & MCP Registry
- Global skills registry UI with per-room enablement overrides; built-in `playwright`, `playwright-interactive`, `chrome-devtools-mcp`, and `fetch-mcp` seeds; async validation via `SKILL_VALIDATE` job queue
- Application-level MCP settings panel with per-room enablement; `AppMcpLifecycleManager`; reactive `mcp.registry.listErrors` RPC
- `db-query` MCP server: scoped read-only SQL access with validation layer

#### References System (`@`-mentions)
- File, folder, task, and goal resolvers with shared reference types
- `ReferenceAutocomplete` component, `useReferenceAutocomplete` hook, `MentionToken` rendering
- `@mention` routing to specific agents in task thread composer; scoped to workflow agents only
- File index service with polling-based cache refresh

#### Short IDs
- Human-readable IDs for tasks and goals (`task-123`, `goal-42`); `ShortIdAllocator` with atomic counter allocation; backfill migrations; short IDs accepted in RPC handlers and URLs with click-to-copy badges

#### Provider & Session
- **GitHub Copilot** as transparent `AgentSession` backend via embedded Anthropic-compatible server
- **Anthropic-compatible HTTP bridge** backed by `codex` app-server
- **GLM-5-Turbo** model support
- Provider-aware session creation, provider-grouped model picker with availability dots, provider badge in session status bar
- Explicit `(modelId, providerId)` pairs for deterministic routing; filter unauthenticated providers from picker
- Graceful degradation on provider unavailability; model switching in TaskView with auto-fallback on rate/usage limits
- OpenAI token refresh/login in settings for Codex
- Native `getContextUsage()` replacing `/context` text parsing

#### Frontend & UI
- **TaskViewV2**: Turn-based conversation view with `TurnSummaryBlock`, `RuntimeMessageRenderer`, `AgentTurnBlock`; client-side pagination; `ReadonlySessionChat` and `SlideOutPanel`
- **LiveQuery migration**: `ChatContainer`, `tasks.byRoom`, `goals.byRoom`, group messages, room skills, and task thread messages migrated to LiveQuery with stale-event guards and reconnect handling
- **Compact task thread**: Config-switchable compact renderer, cleaner agent headers, clickable hidden-message dividers, system:init cards, agent completion state indicators
- **Glass-style chat composer** with multiline-aware bottom padding
- **Mobile polish**: `BottomTabBar` with iOS-style navigation, room-specific bottom tabs, iOS Safari safe-area fix, compact Task Agent node on mobile canvas, redesigned mobile task view header
- **UI overhaul**: Room tab restructure, Agents redesign, visual consistency pass; Button/IconButton/NavIconButton unification; typography + prose refinements; design-tokens module
- **Inbox view**: Direct approve/reject from Inbox without TaskView navigation; semantic status borders; inline reject form
- **Goals editor**: Two-step create wizard, improved cards, metric progress bars, execution history
- **Task UX**: Action dropdown with complete/cancel dialogs, circular progress indicator, reactivate/archive actions, full manual task-status control, `TaskArtifactsPanel`, canvas mode toggle, blocked-reason display
- **`EntityStore<T>`** generic signal-based frontend store pattern; migrated `RoomStore`, `roomSkills`, and global skills
- Agent overlay chat panel, activity members list, workspace history, draft message auto-save with 200k char limit
- Workflow Rules Editor, Custom Agent List and Editor, Space export/import (backend + UI)

#### Backend Infrastructure
- **`ChannelRouter`** with lazy node activation, gate evaluation, and cyclic iteration tracking
- **Job queue** replacing `setInterval`/`queueMicrotask`: `room.tick`, `github.poll`, `session.titleGeneration`, `job_queue.cleanup`, `SKILL_VALIDATE`
- **`ReactiveDatabase`** threaded through managers and repositories; `notifyChange` hooks on `GoalRepository`, `TaskRepository`, `SessionGroupRepository`
- **Named-query registry** with column aliasing and JSON parsing; `liveQuery.subscribe`/`unsubscribe` RPC handlers
- `CompletionDetector` for all-agents-done detection; `NodeExecutionManager` and `node_executions` table
- `AppMcpLifecycleManager` with per-room enablement; room-scoped sessions guarded against missing workspace paths; `defaultPath` propagation and validation
- Live `DaemonHub` event bridging for `room.*`/`goal.*`/`task.*` updates via `StateManager`
- `NotificationSink` interface for Space Agent event injection

### Changed

- **Terminology**: `step` → `node` across storage, runtime, types, and UI; `slot_role` → `agent_name`; `Goal` → `Mission` in UI copy; "Room Agent" → "Coordinator"
- **Transitions removed**: Replaced legacy `WorkflowTransition` with gated channels; removed `advance()` in favor of agent-driven progression; dropped session group tables and `currentNodeId`
- **Task lifecycle**: `failed` state made non-terminal (messages + retry); `archived` status added; `cancelled` → `completed` transition allowed; `needs_attention` auto-revives on new message
- **Lazy loading**: `GoalsEditor`, `RoomAgents`, `RoomSettings`, and `/spaces` page loaded on demand
- **Parallelization**: Daemon unit test shard runner; split rpc online tests into 4 shards; split online space tests and cross-provider tests into 2 jobs each
- **Workflow auto-selection**: Simplified multi-agent space to explicit `workflowId` or AI auto-select only
- Leader gets `create_task`, task management tools, and verifies PR mergeability before `submit_for_review`
- `Config.workspaceRoot` is now optional; `--workspace` flag removed; default DB path with PID lock
- `report_result` now result-only; completion pipeline is sole status arbiter
- Server-side slicing of `spaceTaskMessages.byTask` for compact view

### Fixed

- **Space communication**: Keep node-agent sessions reachable until task is archived; node-agent injection invariant + agent-callable restore
- **Space workflow**: Persist `completionActions` and backfill workflow template tracking; space task review status handling; merge `listGateData` with event updates to prevent race
- **Mobile/iOS**: iOS Safari safe-area gap, bottom tab bar overlap, model dropdown overflow, pointer-event intercepts, `pb-bottom-bar` layout
- **Worktree**: Resolve Task Agent worktree path under `~/.neokai` instead of source repo; artifacts tab uses task worktree path for git diff
- **Sessions**: Resume SDK sessions across workspace/worktree path changes; show stop button in space session composer when agent is running; session error layout + retry button
- **Context**: Refresh context usage after `/compact` completes
- **Runtime**: Recover stuck leaders after rate-limit expiry; clear group rate limit on resume and message send; early return after successful fallback model switch
- **N+1 queries**: Fixed room/task loading queries; added missing DB indexes; parallelized subscriptions; bundled session info into `getGroup`
- **E2E**: Numerous E2E fixes for canvas-based channels, mission terminology, reference autocomplete, gate approval, happy-path pipeline, mobile duplicate overview, workspace selection, pointer events

### CI

- **E2E removed from all automatic triggers** — E2E must now be invoked via `workflow_dispatch` with `run_e2e_only=true`
- Suppressed Node.js 20 deprecation warning in GitHub Actions
- Enabled web tests on PRs to `dev` and fixed 28 pre-existing test failures
- Remove broken Microsoft apt repos before `apt-get update`
- Add `ripgrep` to CI and release sandbox dependencies
- Setup-devproxy composite action with caching; simplified CI by removing intermediate gate jobs

## [0.7.1] - 2026-03-15

### Fixed
- Updated `optionalDependencies` in `npm/neokai/package.json` to reference `0.7.1` platform binaries

## [0.7.0] - 2026-03-14

### Added
- **PR as first-class task data**: PR number, URL, and creation timestamp are now stored on tasks and surfaced in the UI with quick-access buttons in task view and task overview
- **Bypass markers for research/verification tasks**: Workers can now skip git/PR gates for research-only tasks using markers (`RESEARCH_ONLY:`, `VERIFICATION_COMPLETE:`, `INVESTIGATION_RESULT:`, `ANALYSIS_COMPLETE:`) as the first line of their final response — prevents unnecessary PRs for pure analysis work
- **Active session tracking**: Added `activeSession` field on tasks to display real-time working indicators (pulsing badges) without status thrashing when a human injects a message into a running session
- **SDK sub-agent architecture**: Added worker and leader sub-agents to avoid context overflow in long-running tasks; configurable via `room.config.agentSubagents`; built-in Tester sub-agent auto-included for coder agents; leader analysis helpers for read-only tasks; planner plan-writer sub-agent with scope-adaptive file structure
- **Task completion/cancellation UX redesign**: Replaced raw cancel button with a three-dot dropdown menu with `CompleteTaskDialog` and `CancelTaskDialog` modals (confirmation flow, optional summary/reason fields)
- **Stop/terminate sessions from task view**: Amber interrupt button in task view header to interrupt running worker or leader sessions mid-stream without changing task status
- **Dead loop detection**: Levenshtein similarity + count/time-based detection (5 failures / 5 min / 75% similarity) prevents infinite bounce cycles in runtime gates
- **Leader gets room-agent-tools**: Leader agent now has access to task/goal management tools via the `room-agent-tools` MCP server for dynamic plan adjustment

### Changed
- **Task status rename**: `failed` → `needs_attention` for clearer semantic meaning; UI tab labels and localStorage keys updated with backward compatibility
- **Planner workflow**: Planner now correctly creates PR and draft tasks before completing; added planning-specific post-approval workflow where the leader sends the planner back to run Phase 2 instead of merging directly

### Fixed
- **Question handling**: Tasks now pause (stay in `waiting_for_input`) when a worker or leader asks a question via `AskUserQuestion` instead of cancelling or routing to the next agent
- **Worker→Leader routing**: Fixed bug where worker finishes first round but gets stuck without triggering leader; added zombie group detection fix, silent routing failure logging, and `recoverStuckWorkers()` for automatic recovery
- **Real-time task status synchronization**: Fixed 7 room/goal DaemonHub events (`room.task.update`, `room.overview`, `room.runtime.stateChanged`, `goal.*`) not being forwarded to WebSocket clients; added event bridge in `StateManager`
- **State synchronization**: Fixed `submittedForReview` flag not being set on `set_task_status` → `review` transitions, and `resumeWorkerFromHuman` no longer incorrectly changes task to `in_progress` for approvals
- **PR mergeability checks**: Leader now validates PR health (merge conflicts, failing CI) before submitting for human review
- **Duplicate messages after restart**: Fixed race condition where tick loop ran before recovery completed, causing duplicate restart injection messages
- **Model field handling**: Fixed inconsistent model resolution in `buildLeaderHelperAgents` — now uses `resolveModelId`/`resolveProvider` helpers consistently with `buildReviewerAgents`
- **Removed `handoff_to_worker` no-op tool**: Removed legacy compatibility shim from leader agent; updated all prompts and tests
- **Auto-revive failed tasks**: Sending a message to a `needs_attention` task now auto-revives it to `review` status with sessions restored
- **Fail tasks on terminal API errors**: Tasks now fail immediately on terminal API errors instead of bouncing indefinitely

## [0.6.2] - 2026-03-13

### Fixed
- **Configuration**: Bumped patch version for dependency updates

## [0.6.1] - 2026-03-12

### Fixed
- **Configuration**: Fixed kai binary not using ANTHROPIC_BASE_URL from environment and settings.json
  - Preserve user's custom ANTHROPIC_BASE_URL from environment/settings
  - Clear ANTHROPIC_BASE_URL when not user-configured (use default)
  - Preserve all user-configured environment variables from settings.json
  - Improved code clarity and variable naming (renamed `originalBaseUrl` to `userConfiguredBaseUrl`)

## [0.6.0] - 2026-02-?? (date may vary)

### Added
- Enhanced session management and state synchronization
- Improved E2E test reliability with dev proxy

### Fixed
- Various bug fixes and improvements

## [0.5.2] - 2026-02-?? (date may vary)

### Fixed
- Bug fixes and improvements

## [0.5.1] - 2026-02-?? (date may vary)

### Fixed
- Bug fixes and improvements

## [0.5.0] - 2026-02-?? (date may vary)

### Added
- New features and improvements

## [0.4.0] - 2026-01-?? (date may vary)

### Added
- New features and improvements

## [0.3.0] - 2026-01-?? (date may vary)

### Added
- Initial release features
