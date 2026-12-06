# Joining a browser by approval, not a typed code

Status: proposal, 2026-12-06. Design only. Paths without a prefix are under `packages/`.

## Why

A browser without a device cookie gets the pairing page whenever `/ws` answers 401
(`web/src/client.tsx`). That page asks for a code (`web/src/components/pairing/PairPage.tsx`),
and the code comes from `hyperneo pair` in a terminal or from a paired device's settings.
So every new browser needs someone to make a code somewhere else and type it in.

The pieces for something better already exist:

- Paired humans can approve a pending request (`/pair2/pending`, `/pair2/approve` in
  `daemon/src/lib/pairing/pair2-route.ts`).
- A request is completed only by whoever holds the key it was bound to (`decidePairingComplete`
  in `daemon/src/lib/pairing/pair-request-v2.ts`).
- The first-run setup token is minted and redeemed (`daemon/src/lib/pairing/setup-token.ts`,
  `POST /setup`). Nothing prints the link today, and the web app has no `/setup` page.

What is missing is the direction: today the paired side starts a request and the new device
joins it (`/pair2/request` admits only a paired human). A new browser cannot ask to join.

## Not loopback trust

Trusting every request from `127.0.0.1` looks simple but proves nothing: a tailnet proxy
or reverse proxy forwards remote requests from the loopback address
(`docs/design/first-run-setup.md` makes the same call). Being on the machine is proven by
reading an owner-only file, which the local CLI and the desktop shell already do
(`daemon/src/lib/pairing/local-credential.ts`).

## The design

There is one join page. Every new browser shows the same thing: a QR code and a short
match code, then it waits. What differs is who presses Allow.

**1. The browser asks to join.** An unpaired browser opening HyperNeo creates a join
request: a `pairing_requests` row that is bound at birth to a key the browser makes
(Ed25519 through `@noble/curves`, which works on plain `http` where WebCrypto may not). The
browser keeps the private key in memory, polls `/pair2/status`, and completes with the
existing signed proof once the request is approved. `/pair2/complete` then sets the device
cookie, as `answerPaired` does for `/pair`. When the request expires, the page makes a new
one and redraws the QR code. Only the browser that holds the key can finish, so seeing the
QR code or the request id is not enough to take the grant.

**2. The page shows a QR code and a match code.** The QR code is a link,
`<address>/pair/approve#<requestId>`. Its address is the first allowed host the browser
did not load from (the same list `PairPhoneFlow.tsx` uses), so a phone can reach it when
the browser is on `127.0.0.1`. The match code is four letters derived from the request
and its binding nonce with the shared confirmation-code alphabet
(`shared/pair-confirm-code`).

**3. Anyone paired can approve, three ways.** The same pure gate decides all three: an
active human device, or the terminal while terminal approval is allowed
(`terminalMayApprove`); the request is pending and not expired; and the human picked the
right match code. Every path asks the same thing: the approver sees the requester's name,
address and browser and three match codes, one of them right, and taps the one the new
browser shows. A wrong pick denies the request. No typing, and no path approves with a
bare Allow.

- *Scan.* A paired phone scans the QR code. Its browser, or the phone app, opens the
  approve link with the pick. A scan alone proves nothing: a QR code can be relayed by
  photo or chat, so the pick against the screen in front of the approver is what counts.
  Device cookies are per host, so the phone must be paired on the host the link names;
  otherwise the link opens the join page on the phone instead.
- *Card.* Every paired browser and phone gets a card for each pending join request, with
  the same pick.
- *Terminal.* `hyperneo devices approve` lists pending join requests and asks for the
  same pick. It works over SSH, so a human with no paired device at hand but with access
  to the daemon's machine can still get in.

When several approvers are around, whichever acts first wins. The others' cards close.

**4. The same machine needs no approval.** `hyperneo open` asks the daemon over the local
credential for a one-time link and opens the default browser on it. In the first-device
window, it is the setup link and grants the owner. This is the one way a human at a
terminal gets the setup link: the daemon does not print the token, because a daemon
started by a service manager has no terminal and its output lands in logs. It prints
only `Run hyperneo open to finish setup.` The desktop shell keeps reading the
`setup-token` file (`docs/design/first-run-setup.md`, updated to match). Later it grants an ordinary human
device, and only while terminal approval is allowed. Both redeem at `/setup`. The web app
gets the `/setup` page that redeems the token from the URL fragment.

**5. Nothing at hand.** With no paired device and no access to the daemon's machine,
there is no way in. This is on purpose. With terminal approval turned off, the terminal
path is closed too, and the remedy stays `hyperneo devices reset-human`.

## Safety

- A join request lives 90 seconds (`PAIRING_REQUEST_TTL_MS`) and grants nothing until
  approved and completed with the bound key.
- Creating a join request needs no credential, so it is new unauthenticated surface. It
  stays behind the existing Host and Origin guard (`daemon/src/lib/pairing/origin-host.ts`),
  so only someone who can reach the daemon can create one. Open join requests are capped,
  and creating one deletes expired join rows that never completed in the same
  transaction, so the table stays bounded at the cap. Nothing deletes `pairing_requests`
  rows today (`daemon/src/storage/repositories/pairing-request-repository.ts`).
  Creating one never calls the shared limiter's `fail`, so join traffic cannot lock out
  code pairing (`daemon/src/lib/pairing/pairing-limiter.ts` locks all pairing for 15 minutes
  after 20 failures an hour).
- Every approval path requires the match pick, so a stray or relayed request cannot be
  approved by a tap. A wrong pick denies it.
- Approval is refused for synthetic identities (`local-rpc:*`, `agent-read:*`) on the web
  routes, as today. The terminal path goes through its own operation, gated by
  `terminalMayApprove`.
- First-device requests keep their own rule: they complete without approval only inside
  the first-device window (`docs/design/pairing-v2-approval.md`).

## What goes away

The typed-code form on the browser pairing page. `POST /pair` stays for native clients
and for daemon, relay and agent codes, which never run in a browser
(`non_human_code_in_browser` in `daemon/src/lib/pairing/pair-route.ts`). `hyperneo pair`
stays for those kinds. A browser's only way in becomes the join page, the setup link or
`hyperneo open`.

## Change plan

Each slice is one PR from `dev`, failing tests first.

1. **Daemon: join requests.** A route that creates a request bound to the caller's key,
   the match code, the cap, and the cookie on browser completion.
2. **Daemon: the approve gate.** One pure decision for scan, card and terminal; a
   `device.pair.join.approve` operation for the terminal.
3. **Web: the join page.** QR code, match code, polling, renewal on expiry.
4. **Web: approve link and cards.** `/pair/approve` and the three-choice card.
5. **CLI: `hyperneo devices approve` and `hyperneo open`,** with the `/setup` page.
6. **Delete:** the typed-code form on the browser pairing page.

Acceptance:

| Case | Expected |
|---|---|
| New browser, a paired phone scans its QR code and picks the right match code | the browser is in within one poll |
| New browser, a paired browser picks the right match code | the browser is in |
| The same with the wrong match code | the request is denied; the new page shows a fresh request |
| New browser, `hyperneo devices approve` over SSH, terminal approval on | the browser is in |
| The same with terminal approval off | refused |
| Another browser that knows only the request id calls complete | refused |
| `hyperneo open` on the daemon's machine | the default browser opens signed in |
| New daemon, `hyperneo open` | the setup link grants the owner |
| Forty join requests in a minute from an unpaired visitor | the cap holds; `hyperneo pair` codes still redeem |
| Join requests created for an hour | expired join rows are gone; the table holds at most the cap |

## Out of scope

Accounts and passwords. The phone app's handling of the approve link is a change in the
phone app; until then its user scans with the phone's camera and approves in its browser.
