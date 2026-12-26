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
an AI provider" with an Add button.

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

**Key entry needs a safe connection.** These screens enforce the rule. It applies to the daemon connection that carries the
key: `wss`, the relay, or `ws` to a loopback address. The page's own address, or running on the
daemon's computer, is not enough. A key request belongs to the connection it was allowed on: if that
connection drops, the request fails and is not sent on the next one.

On any other connection, such as plain HTTP on the local network, the page still works but shows no
key field. It says to connect over HTTPS or the relay, or to add the key in a browser that opens
HyperNeo at `localhost` on the daemon's computer.

## How the clients stay the same

Every client uses the calls full settings uses: `providers.list`, `auth.providers`,
`providers.create`, `providers.update`, `providers.delete`, `auth.login` and `auth.submitCallback`. Each reads again on `providers.changed` and on reconnect, so a provider
added on the phone appears on an open web page. No settings are stored on a client.

**One state per provider.** Today the web works out a provider's state itself
(`provider-status.ts`). `providers.list` returns it instead, as `state`: `ready`,
`needs_sign_in`, `refused`, `unreachable` or `off`. `state` decides only whether the provider is
usable, so the phones do not need a copy of that rule. A recorded `credential` failure means
`refused` for a key and `needs_sign_in` for a sign-in. A `transient` failure or a failed connection
check means `unreachable`, so no one is told to replace a working key. A sign-in due for a refresh still counts as `ready`. The web keeps today's
words for both, and the raw error text, from `authStatus` and `healthStatus`, so full settings
reads the same.

**Inherited credentials.** A Claude Code sign-in or an environment key found at the daemon's
first start becomes a provider record. `providers.list` reports it as available, so its state is
`ready` and the page does not ask for setup. The screen says where it comes from. A
Claude Code sign-in cannot be removed here, as in full settings.

## Checking a key before saving it

Today a key is saved without a check. `providers.test` then calls `getModels()`, which can return
cached or built-in models, or an empty list, after a refusal. So a bad key can look healthy.

On these screens, "Save and check" checks the typed key first, with a fresh request to the provider
that needs the key:

| Result | What happens |
|---|---|
| accepted | the key is saved, which wakes a waiting message as it does today |
| refused (HTTP 401 or 403) | nothing is saved; the screen says the key was refused |
| unknown (timeout, other error) | nothing is saved; the screen says the key could not be checked |

When nothing is saved, the key already in use and its failure record stay as they were. The check
and the save are one daemon call: an option on `providers.create` and `providers.update`. Full
settings does not send the option, so it saves and tests as today. The check covers every provider
that takes a key, Claude included.

## The first message

A message sent with no provider already waits in the daemon's delivery queue and is tried again
every 30 seconds (`NO_PROVIDER_RETRY_MS`). Tried on an isolated daemon: after a provider was added,
the message got one model request and one reply. This design keeps that queue. Clients never resend.

What is missing is telling the user. The daemon saves a text notice in the waiting session ("No
model service is logged in yet…"), but Neo's chat does not show it. A new optional field,
`providerNotice`, is set while Neo's message waits for that reason and is gone once it goes out.
The chat then shows "Neo needs an AI provider" and the Add button. For Neo's own sessions the field
replaces the text; other sessions keep it.

The field is sent in `neo.snapshot` and in the `neo.working` event. That event is skipped today when
`working` is unchanged; it will also be sent when only the notice appears or clears.

**Older apps.** `working` and the values of `modelHold.reason` do not change. A phone app from
before this change ignores the new field and behaves as it does today.

**Known gap, for a separate fix:** when a provider that worked starts refusing its key, the next
message is marked delivered and never answered, and today's Retry cannot recover it.

## Implementation steps

One PR each, in order. Each starts from the updated target branch after the ones it needs
have merged.

| # | Where | Change | Needs | Size |
|---|---|---|---|---|
| 1 | daemon | Each provider can check a typed key (internal; no new call) |  | Estimate: 7 files, 160 lines, 220 test lines |
| 2 | daemon | A key can be saved only after that check accepts it | 1 | Estimate: 3 files, 60 lines, 140 test lines |
| 3 | daemon, web | `providers.list` returns `state`; the web's rule reads it |  | Estimate: 4 files, 90 lines, 120 test lines |
| 4 | daemon | `providerNotice` says Neo waits for a provider |  | Estimate: 5 files, 90 lines, 140 test lines |
| 5 | web | AI providers with key entry | 2, 3 | Estimate: 5 files, 200 lines, 200 test lines |
| 6 | web | Claude, GitHub and ChatGPT sign-in there | 5 | Estimate: 3 files, 80 lines, 100 test lines |
| 7 | web | The chat notice with its Add button | 4, 6 | Estimate: 3 files, 60 lines, 80 test lines |
| 8 | web | Neo's model in the drawer | 5 | Estimate: 2 files, 50 lines, 60 test lines |
| 9 | iPhone | AI providers with key entry | 2, 3 | Estimate: 5 files, 220 lines, 170 test lines |
| 10 | iPhone | Claude and GitHub sign-in there | 9 | Estimate: 3 files, 70 lines, 80 test lines |
| 11 | iPhone | The chat notice with its Add button | 4, 10 | Estimate: 3 files, 60 lines, 70 test lines |
| 12 | iPhone | Neo's model in Settings | 9 | Estimate: 2 files, 50 lines, 50 test lines |
| 13 | Android | AI providers with key entry | 2, 3 | Estimate: 4 files, 230 lines, 160 test lines |
| 14 | Android | Claude and GitHub sign-in there | 13 | Estimate: 3 files, 150 lines, 120 test lines |
| 15 | Android | The chat notice with its Add button | 4, 14 | Estimate: 3 files, 70 lines, 70 test lines |
| 16 | Android | Neo's model in Settings | 13 | Estimate: 2 files, 50 lines, 50 test lines |

Steps 5 and 6 reuse the web's key and sign-in forms, and step 10 the iPhone's sign-in sheet. Each
client step is usable on its own. The three clients can be built in parallel.

## Acceptance

Each row is a journey on an isolated daemon, driven through the client. The first three run on all
four: web, desktop, iPhone and Android.

| Case | Expected |
|---|---|
| New daemon, no provider, send a message, then add a provider from the chat link | the notice shows, then clears; the message gets one reply, with no second copy |
| Pick Neo's model in Settings, then send a message | that model answers |
| Claude sign-in, GitHub sign-in, and a key | each ends with the provider ready and a first reply from Neo |
| Add a provider on the phone while the web page is open | the web shows it without a reload |
| A refused key, for each provider that takes one | the screen says it was refused; nothing is saved and a waiting message keeps waiting |
| Replacing a working key with a refused one, or the check times out | the screen says so; the old key still works |
| The chat is already open when a message starts and stops waiting | the notice appears and clears without a reload |
| Today's iPhone and Android apps with the new daemon, while a message waits | they load and behave as today, with no new or wrong notice |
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
- **Recovering a message whose key was refused:** the known gap above needs its own fix.
- **A daemon check on how a key arrives:** full settings still accepts keys over plain HTTP, as today.
- **Models for workers:** they are chosen automatically, and the user can tell Neo a preference.
- **A combined settings read or a shared provider catalog:** the existing calls are enough.
