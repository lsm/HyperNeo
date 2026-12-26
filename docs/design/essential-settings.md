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

**Key entry needs an encrypted connection:** HTTPS, the relay, or a page opened on the daemon's own
computer. A phone can also be connected over plain HTTP on the local network. There the page still
works, but the key screen shows no key field. It says to connect over HTTPS or the relay, or to
add the key in a browser on the daemon's computer. The client checks the connection in use again
when Save is pressed, because a phone can change address while the screen is open.

## How the clients stay the same

Every client uses the calls full settings uses: `providers.list`, `auth.providers`,
`providers.create`, `providers.update`, `providers.delete`, `providers.test`, `auth.login` and
`auth.submitCallback`. Each reads again on `providers.changed` and on reconnect, so a provider
added on the phone appears on an open web page. No settings are stored on a client.

**One state per provider.** Today the web works out a provider's state itself
(`provider-status.ts`). `providers.list` returns it instead, as `state`: `ready`,
`needs_sign_in`, `refused`, `unreachable` or `off`. `state` decides only whether the provider is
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

**One record.** The daemon already keeps one failure record per provider
(`provider-failure-store.ts`). Model loading and refused turns write it, `auth.providers` reads it,
and saving a new key clears it. Two gaps are closed:

- `providers.test` writes and clears it too. Today it stores only a health flag, and OpenRouter,
  Ollama Cloud and OpenCode Go hide a refusal by returning an empty or built-in model list. Their
  `getModels()` will throw on a refused key, as Z.ai, Kimi, DeepSeek and MiniMax already do. Other
  failures keep today's fallback list. The Claude check only reads the SDK's model list, so the
  same step must prove that it notices a refused key, or make it send a request that does.
- Delivery reads it too. `isProviderOn` (`session-provider-plan.ts`) decides both whether the
  selected provider can take a message and which others can. It will answer no for a provider with
  a recorded refusal. Today it asks only `isAvailable()`, which for most key providers means that
  a key exists.

The row's `refused` state and the delivery decision then come from the same record. A temporary
failure, such as a timeout, does not block delivery.

**What Neo does when its selected provider is refused:**

| Neo's own fallback list | Neo does |
|---|---|
| has a model that works | answers with it; the row still shows the refused provider |
| is empty, or none works | keeps the message and names the provider in the chat |

In the second case the chat also offers "Use another model" when another provider is ready. Neo
does not switch by itself, because the user chose that model and another may cost money.

**The message is kept.** A key is often found refused only after the turn has started. The daemon
will hold that message as it already does when a Claude sign-in expires (`login-recovery.ts`), and
resume the same message once the key is replaced or the user picks another model.

After saving a key, the client runs `providers.test` and shows the result.

## How a waiting message continues

With no provider, the daemon keeps the message as one delivery job and tries that same job again
every 30 seconds (`NO_PROVIDER_RETRY_MS`). When a provider works, it moves Neo to it and delivers
the message. This works today and does not change. A message that reaches a provider already known
to be refused waits the same way. Clients never resend it.

Tried on an isolated daemon: a message sent with no provider waited; after a provider was added
it was delivered on the next try, with one model request and one reply.

What is missing is the reason. The daemon will send it as a new optional field, `providerNotice`,
in `neo.snapshot` and next to `working` in the `neo.working` event:

| `kind` | When | The chat says | The button opens |
|---|---|---|---|
| `missing` | no provider is set up | "Neo needs an AI provider" | AI providers |
| `failed`, with the provider's id and name | its key is refused, or it does not answer | "Neo can't use OpenRouter" | that provider's screen, which shows why |

When none was selected and several fail, `failed` names the first in the user's order. The field is
set where the daemon decides to wait or hold, and removed when the message is delivered.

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
| 1 | daemon | The key check records a refused key |  | Estimate: 6 files, 90 lines, 180 test lines |
| 2 | daemon, web | `providers.list` returns `state`; the web's rule reads it | 1 | Estimate: 4 files, 90 lines, 120 test lines |
| 3 | daemon | Delivery skips a refused provider | 1 | Estimate: 4 files, 110 lines, 200 test lines |
| 4 | daemon | A message refused during its turn is held | 3 | Estimate: 4 files, 130 lines, 220 test lines |
| 5 | daemon | `providerNotice` says why Neo waits | 4 | Estimate: 7 files, 110 lines, 180 test lines |
| 6 | web | AI providers in the drawer, linked from the chat | 2, 5 | Estimate: 6 files, 300 lines, 280 test lines |
| 7 | web | Neo's model in the drawer | 6 | Estimate: 2 files, 50 lines, 60 test lines |
| 8 | iPhone | AI providers in Settings, linked from the chat | 2, 5 | Estimate: 6 files, 300 lines, 230 test lines |
| 9 | iPhone | Neo's model in Settings | 8 | Estimate: 2 files, 50 lines, 50 test lines |
| 10 | Android | AI providers in Settings with key entry, linked from the chat | 2, 5 | Estimate: 5 files, 300 lines, 210 test lines |
| 11 | Android | Claude and GitHub sign-in | 10 | Estimate: 3 files, 150 lines, 120 test lines |
| 12 | Android | Neo's model in Settings | 10 | Estimate: 2 files, 50 lines, 50 test lines |

Step 6 reuses the web's sign-in and key forms. Step 8 reuses the iPhone's sign-in sheet. Android
has neither, so its sign-in is a separate step.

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
| Today's iPhone and Android apps with the new daemon, in each waiting case | they load and behave as today, with no new or wrong notice |
| A phone on a plain HTTP address opens a key screen | no key field; the page explains what to do; recorded traffic holds no key |
| The connection changes to plain HTTP while a key is typed | Save sends nothing and shows the same explanation |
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
