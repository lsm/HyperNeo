# Essential settings: one short page on every client

Status: proposal, 2026-12-25. Design only. Checked against dev 6922e7842b.
Paths without a prefix are under `packages/`.

## Summary

Every client gets the same short Settings page: AI providers, Neo's model, voice, language
and connection. It holds only what a person must set to use Neo. The web page also serves the
desktop app, which loads the web UI. The full settings page (`/settings`) keeps its pages and
controls and stays one link away on the web.

The values already live in the daemon. The missing parts are the screens, one shared read, and
a ChatGPT sign-in that works away from the daemon's computer.

## What exists today

![The iPhone app today: Settings when paired, and the chat with no provider](essential-settings/today-phone.png)

![The web today: the drawer, first-run sign-in, the chat with no provider, and full settings](essential-settings/today-web.png)

| | Web and desktop drawer | iPhone | Android | Full settings |
|---|---|---|---|---|
| Pairing, connection | yes | yes | yes | yes |
| Add a provider | no | no | no | yes |
| Sign in again | when Neo is held | when Neo is held | no | yes |
| Neo's model | menu in the chat | menu in the chat | menu in the chat | yes |
| Voice service and key | no | no | no | yes |
| Neo's spoken voice | no | yes, saved on the phone | no | yes |
| Language | yes | yes | no | yes |

The web drawer is `web/src/neo/NeoDrawer.tsx`. It is already the web's short settings page, so
this design extends it and adds no third settings surface.

## What a new user must set

Tried on a new isolated daemon, with the web and the iPhone app:

- **A device connection: required.** This works today.
- **A provider: required.** Without one, a message stays "Queued" and neither client says why
  or where to fix it. First-run setup offers only Claude and OpenAI, and can be skipped.
- **Neo's model: optional.** With only a custom endpoint added, Neo switched from its default
  (`sonnet`) to that endpoint's model by itself on the first message.
- **Models for workers: nothing to set.** The model-routing pack ranks the available models
  when a worker starts. The user tells Neo to prefer or avoid one.
- **Voice: optional.** It needs a speech service and that service's API key. Typing works
  without it.

## The page

![Phone mockups](essential-settings/phone.png)

![Web mockups](essential-settings/web.png)

The first four rows have the same order, words and values on every client.

1. **AI providers.** Lists each one with its state, then the ones to add. A provider opens one
   screen: sign in, or paste a key. A connected one offers sign in again or replace key, and
   remove. With none ready, the row says "Add one" in amber.
2. **Neo's model.** Opens the model menu each client already has. It says "Automatic" until
   the user picks one.
3. **Voice.** OpenAI, Deepgram or off, one key, and Neo's voice. One key covers dictation,
   live voice and spoken replies. A custom speech server shows as "Own server" and is edited
   in full settings.
4. **Language.** As today.
5. **Connection.** This device's status and Add a phone. On phones, today's address, relay,
   scan and approval controls move unchanged to the screen behind the status row. A phone
   waiting for Allow still shows on the first page.

Theme stays on the web and Google accounts stay on the iPhone, below the shared rows.

**In the chat.** With no provider ready, the chat shows "Neo needs an AI provider" with an Add
button, in place of the silent queue. First-run setup uses the same provider screens in place
of its two fixed buttons.

**Left out on purpose.** Fast replies, fallback models, thinking, compaction, standing rules,
packs, worker permissions, custom endpoints, tools, connectors and usage. Neo works without
them; they stay in full settings, and Neo can already change some of them when told.

## How the clients stay the same

**One read.** `settings.essentials.read` returns what the page shows, already worked out:

- `providers`: record id, name, state (`ready`, `needs_sign_in`, `error`, `off`) and one line of detail
- `addable`: id, name, description, sign-in label and hint, key link, Kimi regions
- `neoModel`: name, provider and whether the user picked it
- `voice`: service, whether a key is saved, the voice, and the voices to choose from
- `language`

It never returns a key. It stores nothing: it derives from the provider records, auth status,
global settings and the speech catalog. Today the list of addable providers
(`provider-catalog.ts`) and the state rules (`provider-status.ts`) exist only in the web
bundle, so a phone would need its own copy. They move to `shared`, and both the daemon
operation and full settings use them there.

**Existing writes.** The page uses the calls full settings uses: `providers.create`,
`providers.update`, `providers.delete`, `providers.test`, `auth.login`, `auth.submitCallback`,
`neo.preferences.set` and `settings.global.update` (language). After a key is saved the client
runs `providers.test` and shows the result. That test misses two cases today: OpenRouter and
OpenCode Go answer a refused key with an empty or built-in model list, so it reports them as
healthy. Step 3 makes it report the refusal.

**One new voice write.** `voice.service.set` takes `{service, apiKey?, voice?}`, from a person
only. It fills all three parts from the daemon's presets, saves the key for that host, records
the `voice.provider` preference that Neo's card uses, and publishes the settings. `service:
"off"` turns the parts off and keeps the key. The client then runs `voice.testConnection`.
The iPhone's own saved voice (default `vivian`, which OpenAI does not have) stops deciding and
is deleted.

**Live updates.** Clients read again on `providers.changed`, on a settings change and on
reconnect, so a key added on the phone shows on an open web page.

## ChatGPT sign-in away from the daemon

OpenAI redirects to `http://localhost:1455/auth/callback`
(`anthropic-to-codex-bridge-provider.ts`), and only the daemon's computer listens there. From
a phone or another computer's browser the sign-in cannot finish. Claude (paste a code) and
GitHub Copilot (enter a code) already work from anywhere.

The Codex provider gains `submitOAuthCallback`, the call Claude's sign-in uses:

- **Phone:** the app listens on its own port 1455 during the sign-in and hands the callback to
  the daemon, as the iPhone's Google sign-in does now.
- **Browser on another computer:** the page fails to load after sign-in; the user pastes its
  address into the same field Claude uses.
- **Browser on the daemon's computer:** unchanged.

The daemon keeps the PKCE verifier, checks `state`, and exchanges the code once, whichever
way it arrives first. One trap: `auth.login` saves credentials through `onCredentialsChanged`
only when a provider has no `submitOAuthCallback` (`auth-handlers.ts`). Adding the method
without changing that check would stop the local sign-in from being saved.

OpenAI's device-code sign-in was the other option. It is a beta that the user, or a workspace
admin, must first turn on in ChatGPT.

## Keys

- Keys are typed only on these screens, in a hidden field that is cleared after saving. Neo
  never asks for one in chat; it links to the screen.
- Keys go to the daemon's existing credential store. No client saves or reads one back.
- Key fields need HTTPS, the relay (end-to-end encrypted) or the daemon's own computer. On
  plain HTTP over a network the screen says so and offers no field.

## Implementation steps

One PR each, in order. Each starts from the updated target branch after the ones it needs
have merged.

| # | Where | Change | Needs | Size |
|---|---|---|---|---|
| 1 | shared, web | Move the provider list and state rules to `shared`; no behaviour change |  | Estimate: 6 files, 200 lines, 20 test lines (mostly moved) |
| 2 | daemon | `settings.essentials.read` | 1 | Estimate: 4 files, 180 lines, 180 test lines |
| 3 | daemon | `providers.test` reports a refused OpenRouter or OpenCode Go key |  | Estimate: 3 files, 40 lines, 80 test lines |
| 4 | daemon | Codex `submitOAuthCallback`, with the local sign-in still saved |  | Estimate: 3 files, 120 lines, 180 test lines |
| 5 | daemon | `voice.service.set` |  | Estimate: 5 files, 180 lines, 200 test lines |
| 6 | web | AI providers in the drawer, with the ChatGPT paste field | 2, 3, 4 | Estimate: 5 files, 280 lines, 250 test lines |
| 7 | web | First-run setup uses those screens; its two buttons go | 6 | Estimate: 2 files, 80 lines, 80 test lines |
| 8 | web | Neo's model and Voice in the drawer; final row order | 5, 6 | Estimate: 4 files, 220 lines, 200 test lines |
| 9 | web | "Neo needs an AI provider" in the chat | 6 | Estimate: 3 files, 90 lines, 100 test lines |
| 10 | iPhone | Move connection controls to their own screen; no behaviour change |  | Estimate: 2 files, 200 lines, 40 test lines (mostly moved) |
| 11 | iPhone | AI providers: list, key entry, Claude and Copilot sign-in | 2, 3, 10 | Estimate: 5 files, 280 lines, 200 test lines |
| 12 | iPhone | ChatGPT sign-in through the phone's own port | 4, 11 | Estimate: 3 files, 90 lines, 120 test lines |
| 13 | iPhone | Neo's model and Voice; delete the voice saved on the phone | 5, 11 | Estimate: 4 files, 200 lines, 150 test lines |
| 14 | iPhone | "Neo needs an AI provider" in the chat | 11 | Estimate: 2 files, 70 lines, 80 test lines |
| 15 | Android | The same page: providers and key entry | 2, 3 | Estimate: 4 files, 280 lines, 180 test lines |
| 16 | Android | ChatGPT sign-in, and "Neo needs an AI provider" in the chat | 4, 15 | Estimate: 4 files, 200 lines, 150 test lines |
| 17 | Android | Neo's model, Voice and Language | 5, 15 | Estimate: 4 files, 220 lines, 150 test lines |

Android needs the same page: its Settings holds only connection, relay, waiting phones, forget
and the app version. It comes last so it copies a settled design.

## Acceptance

Each row is one journey on an isolated daemon, driven through the client.

| Case | Expected |
|---|---|
| New daemon, no provider, send a message | the chat says a provider is needed; after adding one, the same message is answered |
| Add a key on the phone while the web page is open | the web lists the provider without a reload |
| A key the provider refuses | the screen says it was refused, and the provider is not shown as ready |
| ChatGPT sign-in from a phone, from another computer, and on the daemon's computer | all three finish and survive a daemon restart |
| A ChatGPT callback with the wrong `state` | refused, and the sign-in stays open |
| Choose OpenAI and enter a key under Voice | dictation, live voice and spoken replies all use it; full settings shows the same values |
| Change Neo's voice on the phone | the next spoken reply on the web uses it |
| Any reply from `settings.essentials.read` | contains no key |
| An agent calls `voice.service.set` | refused |
| Full settings before and after | the same pages and controls |
