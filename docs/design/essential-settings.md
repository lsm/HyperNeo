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
an AI provider" with an Add button. When one is set up but fails, the chat names it and opens its
screen. When Neo is held because a sign-in or key stopped working,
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

## A key check that notices a refusal

`providers.test` calls `getModels()` and ignores the result. Three providers hide a refused key
there: OpenRouter and Ollama Cloud return an empty list, and OpenCode Go returns its built-in
list. All three are reported healthy.

Their `getModels()` will throw on a refused key, as Z.ai, Kimi, DeepSeek and MiniMax already do.
Other failures keep today's fallback list. The test then fails, the state is `refused`, and
Neo's provider choice skips it. The Claude check only reads the SDK's model list; the same step
must prove that it notices a refused key, or make it send a request that does.

After saving a key, the client runs `providers.test` and shows the result.

## How a waiting message continues

This works today and does not change. With no provider, the daemon keeps the message as one
delivery job and tries that same job again every 30 seconds (`NO_PROVIDER_RETRY_MS`). When a
provider works, it moves Neo to it and delivers the message. Clients never resend it.

Tried on an isolated daemon: a message sent with no provider waited; after a provider was added
it was delivered on the next try, with one model request and one reply.

What is missing is the reason. While the job waits, `neo.snapshot` shows nothing. The daemon
already tells two cases apart (`decideSessionProvider`), and will report each as a new
`modelHold` reason in `working`:

| Reason | When | The chat says | The button opens |
|---|---|---|---|
| `no_provider` | no provider is set up | "Neo needs an AI provider" | AI providers |
| `provider_failed` | one is set up, but its key is refused or it does not answer | "Neo can't use OpenRouter" | that provider's screen, which shows why |

When several fail, `provider_failed` names the first in the user's order. Either reason is set
where the daemon decides to wait and cleared when the message is delivered, so no notice appears
while a provider works.

Today the daemon also saves a text notice in the waiting session ("No model service is logged in
yet…"). Neo's chat does not show it. For Neo's own sessions the hold replaces that text. Other
sessions do not show these holds, so they keep the text as their only notice.

## Implementation steps

One PR each, in order. Each starts from the updated target branch after the ones it needs
have merged.

| # | Where | Change | Needs | Size |
|---|---|---|---|---|
| 1 | daemon | The key check reports a refused key |  | Estimate: 5 files, 70 lines, 140 test lines |
| 2 | daemon, web | `providers.list` returns `state`; the web's rule reads it | 1 | Estimate: 4 files, 90 lines, 120 test lines |
| 3 | daemon | Neo's hold says why no provider works | 1 | Estimate: 6 files, 90 lines, 160 test lines |
| 4 | web | AI providers in the drawer, linked from the chat | 2, 3 | Estimate: 6 files, 280 lines, 250 test lines |
| 5 | web | Neo's model in the drawer | 4 | Estimate: 2 files, 50 lines, 60 test lines |
| 6 | iPhone | AI providers in Settings, linked from the chat | 2, 3 | Estimate: 6 files, 300 lines, 200 test lines |
| 7 | iPhone | Neo's model in Settings | 6 | Estimate: 2 files, 50 lines, 50 test lines |
| 8 | Android | AI providers in Settings with key entry, linked from the chat | 2, 3 | Estimate: 5 files, 300 lines, 180 test lines |
| 9 | Android | Claude and GitHub sign-in | 8 | Estimate: 3 files, 150 lines, 120 test lines |
| 10 | Android | Neo's model in Settings | 8 | Estimate: 2 files, 50 lines, 50 test lines |

Step 4 reuses the web's sign-in and key forms. Step 6 reuses the iPhone's sign-in sheet. Android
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
| The only provider has a refused key, send a message | the chat names that provider and opens its screen; after a good key the message gets one reply |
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
