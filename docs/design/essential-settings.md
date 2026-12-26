# Essential settings: AI providers and Neo's model on every client

Status: proposal, 2026-12-25. Design only. Checked against dev b70349854a.
Paths without a prefix are under `packages/`.

## Summary

To use Neo, a person needs a connected device and one working AI provider. Connecting works on
every client today. Adding a provider works only in the web's full settings.

This design adds two rows to the short Settings page each client already has: **AI providers**
and **Neo's model**. The chat gets a link to the first when Neo has no provider. Pairing and
connection controls stay where they are. The full settings page (`/settings`) stays as it is.

## What exists today

![The iPhone app today: Settings when paired, and the chat with no provider](essential-settings/today-phone.png)

![The web today: the drawer, first-run sign-in, the chat with no provider, and full settings](essential-settings/today-web.png)

| | Web and desktop drawer | iPhone | Android | Full settings |
|---|---|---|---|---|
| Pairing, connection | yes | yes | yes | yes |
| Add a provider | no | no | no | yes |
| Sign in again | when Neo is held | when Neo is held | no | yes |
| Neo's model | menu in the chat | menu in the chat | menu in the chat | yes |

The web's short page is `web/src/neo/NeoDrawer.tsx`. The desktop app loads the web UI, so it
gets the same page.

## The page

![Phone mockups](essential-settings/phone.png)

![Web mockups](essential-settings/web.png)

1. **AI providers.** Lists the added ones with their state, then the ones to add. When none is
   ready the row says "Add one". A provider opens one screen to sign in, enter or replace a key,
   or remove it.
2. **Neo's model.** Shows the current model and opens the model menu that client already has.

Android gets the same two rows and screens as the iPhone.

**In the chat.** When a message is waiting because no provider is set up, the chat says "Neo needs
an AI provider" with an Add button. When Neo's provider fails, the chat names it and
opens its screen. When Neo is held because a sign-in or key stopped working,
the existing notice opens that provider's screen.

## Setting up a provider

| Path | Web | Desktop | iPhone | Android |
|---|---|---|---|---|
| Claude: sign in, paste the code | yes | yes | yes | yes |
| GitHub Copilot: sign in, enter the code | yes | yes | yes | yes |
| API key: Claude, OpenRouter, Kimi, Z.ai, DeepSeek, MiniMax, OpenCode Go, Command Code, Ollama Cloud | yes | yes | yes | yes |
| ChatGPT: sign in | on the daemon's computer | on the daemon's computer | no | no |

ChatGPT redirects to `http://localhost:1455/auth/callback`, where only the daemon's computer
listens (`anthropic-to-codex-bridge-provider.ts`). Elsewhere the page says to sign in from a
browser on that computer. Once signed in, ChatGPT shows as ready on every client.

Kimi's key screen also asks for the region, as full settings does.

Local Ollama and custom servers are added in full settings. Once added, they appear in the list.

Keys are typed only on these screens, never in chat. They go to the daemon's credential store
and are never sent back.

**Key entry needs a safe connection.** The rule applies to the daemon connection that carries the
key: `wss`, the relay, or `ws` to a loopback address. The page's own address, or running on the
daemon's computer, is not enough. A key request belongs to the connection it was allowed on: if that
connection drops, the request fails and is not sent on the next one.

On any other connection, such as plain HTTP on the local network, the page still works but shows no
key field. It says to connect over HTTPS or the relay, or to add the key in a browser that opens
HyperNeo at `localhost` on the daemon's computer.

## How the clients stay the same

Every client uses the calls full settings uses: `providers.list`, `auth.providers`,
`providers.create`, `providers.update`, `providers.delete`, `providers.test`, `auth.login` and
`auth.submitCallback`. Each reads again on `providers.changed` and on reconnect, so a provider
added on the phone appears on an open web page. No settings are stored on a client.

**One state per provider.** Today the web works out a provider's state itself
(`provider-status.ts`). `providers.list` returns it instead, as `state`: `ready`,
`needs_sign_in`, `unchecked`, `refused`, `unreachable` or `off`. `state` decides only whether the provider is
usable, so the phones do not need a copy of that rule. A failed connection check counts as
`unreachable`, and a sign-in due for a refresh still counts as `ready`. The web keeps today's
words for both, and the raw error text, from `authStatus` and `healthStatus`, so full settings
reads the same.

**Inherited credentials.** A Claude Code sign-in or an environment key found at the daemon's
first start becomes a provider record. `providers.list` reports it as available, so its state is
`ready` and the page does not ask for setup. The screen says where it comes from. A
Claude Code sign-in cannot be removed here, as in full settings.

## A refused key

Tried on an isolated daemon, with a provider that answered once and then refused the key. The next
message was marked delivered and never answered, and the snapshot said nothing. Adding a second,
working provider did not help the next message. Repairing the first did not bring either back.

**One record decides.** The daemon already keeps one failure record per provider
(`provider-failure-store.ts`). Model loading and refused turns write it, and `auth.providers` reads
it. The row's `refused` state and delivery will both read it. Delivery does so in `isProviderOn`
(`session-provider-plan.ts`), which today asks only `isAvailable()`: for most key providers, that a
key exists. A temporary failure, such as a timeout, does not block a provider that worked.

**A real key check.** `providers.test` calls `getModels()` today, which can return cached or
built-in models, or an empty list, after a refusal. It will instead make a fresh request that needs
the key and return a typed result:

| Result | Effect |
|---|---|
| accepted | clears the record; the provider is ready |
| refused (HTTP 401 or 403) | records a refusal |
| unknown (timeout, other error) | changes nothing and says the key could not be checked |

A result counts only if the credential has not changed since the check began. The same rule covers
every provider that takes a key, Claude included.

**Saving a key checks it first.** Today saving clears the record and wakes delivery at once. Saving
a key will mark the provider `unchecked`, store the key and run the check in the same call. Delivery
skips an `unchecked` provider, so a waiting message cannot go out before the check passes. If the
result is unknown, the waiting message's next try checks again.

**When Neo's selected provider cannot be used,** delivery tries Neo's own fallback list, with the
chain that usage limits already use. If a model there works, it answers. If not, the message waits.
Today this case can end the message with an error when another provider is on; for Neo it will wait
instead. The chat then offers "Use another model" when another provider is ready. Neo does not pick
one by itself, because the user chose that model and another may cost money.

## How a waiting message continues

There is one path: the daemon's delivery queue. A waiting message is one saved job under its
original ID, tried again every 30 seconds (`NO_PROVIDER_RETRY_MS`). Each try reads the provider
state and Neo's model afresh, so adding a provider, repairing a key and picking another model all
lead to the same next try. The job survives a daemon restart. Clients never resend.

- **No provider:** this works today. Tried on an isolated daemon: the message waited, and after a
  provider was added it got one model request and one reply.
- **Key refused during the turn:** the message is already marked delivered. The daemon ends the
  turn and gives the message back to the queue in one transaction, as the Retry button does
  (`retryPrompt`). From then on only the queue owns it. This does not use the Claude sign-in hold,
  which a model switch cancels.

## Telling the user why

The daemon saves a typed reason on the waiting job, in place of today's text. A new optional field,
`providerNotice`, is read from that job, so it goes away when the message is delivered:

| `kind` | When | The chat says | The button opens |
|---|---|---|---|
| `missing` | no provider is set up | "Neo needs an AI provider" | AI providers |
| `failed` | the provider that blocked this message, by id and name | "Neo can't use OpenRouter" | that provider's screen, which shows why |
| `failed`, no provider named | none was selected and none works | "None of your AI providers works" | AI providers |

It is sent in `neo.snapshot` and in the `neo.working` event. That event is skipped today when
`working` is unchanged; it will also be sent when only the notice appears, changes or clears.

**Older apps.** `working` and the values of `modelHold.reason` do not change, and these waits are
not added to them. A phone app from before this change ignores the new field and behaves as it does
today.

Today the daemon also saves a text notice in the waiting session ("No model service is logged in
yet…", or "key rejected"). Neo's chat does not show it. For Neo's own sessions `providerNotice`
replaces that text. Other sessions do not show it, so they keep the text as their only notice.

## Implementation steps

One PR each, in order. Each starts from the updated target branch after the ones it needs
have merged.

| # | Where | Change | Needs | Size |
|---|---|---|---|---|
| 1 | daemon | `providers.test` makes a real key check |  | Estimate: 7 files, 160 lines, 220 test lines |
| 2 | daemon | Saving a key checks it before use | 1 | Estimate: 4 files, 90 lines, 160 test lines |
| 3 | daemon, web | `providers.list` returns `state`; the web's rule reads it | 2 | Estimate: 4 files, 90 lines, 120 test lines |
| 4 | daemon | Neo's message waits when its provider is refused | 2 | Estimate: 5 files, 150 lines, 240 test lines |
| 5 | daemon | A key refused during a turn returns the message to the queue | 4 | Estimate: 4 files, 100 lines, 200 test lines |
| 6 | daemon | `providerNotice` says why Neo waits | 5 | Estimate: 7 files, 120 lines, 200 test lines |
| 7 | web | AI providers with key entry | 3 | Estimate: 5 files, 200 lines, 200 test lines |
| 8 | web | Claude, GitHub and ChatGPT sign-in there | 7 | Estimate: 3 files, 80 lines, 100 test lines |
| 9 | web | The chat notice | 6, 8 | Estimate: 3 files, 80 lines, 100 test lines |
| 10 | web | Neo's model in the drawer | 7 | Estimate: 2 files, 50 lines, 60 test lines |
| 11 | iPhone | AI providers with key entry | 3 | Estimate: 5 files, 220 lines, 170 test lines |
| 12 | iPhone | Claude and GitHub sign-in there | 11 | Estimate: 3 files, 70 lines, 80 test lines |
| 13 | iPhone | The chat notice | 6, 12 | Estimate: 3 files, 80 lines, 90 test lines |
| 14 | iPhone | Neo's model in Settings | 11 | Estimate: 2 files, 50 lines, 50 test lines |
| 15 | Android | AI providers with key entry | 3 | Estimate: 4 files, 230 lines, 160 test lines |
| 16 | Android | Claude and GitHub sign-in there | 15 | Estimate: 3 files, 150 lines, 120 test lines |
| 17 | Android | The chat notice | 6, 16 | Estimate: 3 files, 90 lines, 90 test lines |
| 18 | Android | Neo's model in Settings | 15 | Estimate: 2 files, 50 lines, 50 test lines |

Steps 7 and 8 reuse the web's key and sign-in forms, and step 12 the iPhone's sign-in sheet. Each
client step is usable on its own. The three clients can be built in parallel.

## Acceptance

Each row is a journey on an isolated daemon, driven through the client. The first two run on all
four: web, desktop, iPhone and Android.

| Case | Expected |
|---|---|
| New daemon, no provider, send a message, then add a provider from the chat link | the notice shows, then clears; the message gets one reply, with no second copy |
| Claude sign-in, GitHub sign-in, and a key | each ends with the provider ready and a first reply from Neo |
| Add a provider on the phone while the web page is open | the web shows it without a reload |
| A refused key, for each provider that takes one | the screen says it was refused; the provider is not ready and Neo does not use it |
| Neo's provider worked, then refuses the key; no fallback; send a message | the chat names that provider; after a good key the same message gets one reply |
| The same, and the user picks another model instead | the same message gets one reply from that model |
| The same, with a working model in Neo's fallback list | that model answers; the row shows the refused provider |
| A message waits, then a bad key and next a good key are saved | the bad key is never used for the message; the good key brings one reply |
| The key check times out | no success is shown; a refused provider stays refused and a new key stays unchecked |
| The daemon restarts while a refused message waits, then the key is repaired | the same message gets one reply |
| The chat is already open when a message starts and stops waiting | the notice appears and clears without a reload |
| Today's iPhone and Android apps with the new daemon, in each waiting case | they load and behave as today, with no new or wrong notice |
| A phone on a plain HTTP address opens a key screen | no key field; the page explains what to do; recorded traffic holds no key |
| The connection changes to plain HTTP while a key is typed, or drops while it is sent | no key goes out on the new connection; the page explains why |
| A web page opened by the daemon computer's plain HTTP network address | no key field, though it is the same computer |
| A daemon started with an inherited Claude sign-in | the provider is ready, no notice shows, and the first message is answered |
| ChatGPT in a browser on the daemon's computer | the sign-in finishes and Neo answers |
| ChatGPT from any other device | no sign-in button; the page says where to sign in |
| Any `providers.list` or `auth.providers` reply | contains no key |
| Full settings before and after | the same pages and controls |

## Out of scope

- **Voice service and key:** typing works without them, and a shared voice key needs its own
  design.
- **Language:** it has a default, and today's control stays.
- **First-run setup:** it can be skipped, and the chat link covers people who do.
- **Rearranging connection controls:** they work today.
- **ChatGPT sign-in from other devices:** it needs a new callback path and its own design.
- **Models for workers:** they are chosen automatically, and the user can tell Neo a preference.
- **A combined settings read or a shared provider catalog:** the existing calls are enough.
