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

There is one join page. Every new browser shows the same thing: a match code, a QR code
when the phone can reach the address, then it waits. What differs is who approves.

**1. The browser asks to join.** An unpaired browser opening HyperNeo creates a join
request under new `/join` routes. A join request is a `pairing_requests` row marked as a
browser join, bound at birth to a key the browser makes (Ed25519 through `@noble/curves`,
since WebCrypto needs a secure context). The browser keeps the private key in memory, polls
for its state, and completes with the existing signed proof once approved; completion sets
the device cookie, as `answerPaired` does for `/pair`. Only the browser holding the key can
finish, so seeing the QR code or the request id is not enough. When the request expires,
the page makes a new one.

A join request is never a first-device request. While the first-device window is open
(a new daemon, or an open `hyperneo devices reset-human`), creation is refused and the page
says to run `hyperneo open` on the daemon's machine. Otherwise an unauthenticated visitor
could complete its own request as owner (`decidePairingComplete` in
`daemon/src/lib/pairing/pair-request-v2.ts` grants first-device rows with no approval).

The `/join` routes reuse the v2 table and proof but are not behind `HYPERNEO_PAIRING_V2`,
which today gates all of `/pair2` (`daemon/src/app.ts`).

**2. The page shows a match code, and a QR code when it can.** The match code is four
letters derived from the request and its binding nonce with the shared confirmation-code
alphabet (`shared/pair-confirm-code`). The QR code is `<origin>/join/approve#<requestId>`
on the page's own origin. On a loopback origin there is no address a phone can reach, so
the page shows no QR code and points to the card and terminal paths.

**3. Anyone paired can approve, three ways, one gate.** One pure gate decides all three:
the approver is an active human device, or the terminal while terminal approval is allowed
(`terminalMayApprove`); the request is a pending, unexpired join; and the human picked the
right match code. The approver sees the requester's name, address and browser and three
match codes, one of them right, and taps the one the new browser shows. A wrong pick
denies the request. No typing, and no path approves with a bare Allow. Join rows are
handled only by the `/join` routes. From the first slice that creates them, every existing
`/pair2` reader and writer (status, pending, approve, deny, cancel, complete) is scoped to phone
rows, so no legacy path can read, list, approve, deny, cancel or complete a join row.

- *Scan.* A paired phone scans the QR code and gets the pick. A QR code can be relayed by
  photo or chat, so the scan alone proves nothing. Device cookies are per host, so the
  phone must be paired on the host the link names.
- *Card.* Every paired browser and phone gets a card for each pending join request.
- *Terminal.* `hyperneo devices approve` lists pending join requests and asks for the
  pick. It works over SSH, so a human with no paired device at hand but with access to the
  daemon's machine can still get in.

When several approvers are around, whichever acts first wins. The others' cards close.

**4. The same machine needs no approval.** `hyperneo open` asks the daemon over the local
credential for a one-time link and opens the default browser on it; the link redeems at
`/setup`. The first-run setup plan owns the web page and the first-device command.

- In the first-device window it is the setup link and grants the owner. This is the one
  way a human at a terminal gets the setup link. The daemon prints only `Run hyperneo open
  to finish setup.`, because a daemon started by a service manager has no terminal and its
  output lands in logs. The desktop shell keeps reading the `setup-token` file
  (`docs/design/first-run-setup.md`, updated to match).
- Later it grants an ordinary human device. That link lives 60 seconds, is tied to the
  current reset window so `hyperneo devices reset-human` voids it, is checked against
  terminal approval when redeemed, and is consumed in the same transaction as the grant,
  so two redemptions grant once.

**5. Nothing at hand.** With no paired device and no access to the daemon's machine,
there is no way in. This is on purpose. With terminal approval turned off, the terminal
path is closed too, and the remedy stays `hyperneo devices reset-human`.

## Safety

- A join request lives 90 seconds (`PAIRING_REQUEST_TTL_MS`) and grants nothing until
  approved through the gate and completed with the bound key.
- Creating a join request needs no credential, so it is new unauthenticated surface. It
  stays behind the existing Host and Origin guard (`daemon/src/lib/pairing/origin-host.ts`).
  Open join requests are capped.
- Join rows do not pile up. Creating one deletes expired, ungranted join rows in the same
  transaction, and a completed join deletes its own row in the grant transaction; the
  device row keeps the fact. Nothing deletes `pairing_requests` rows today
  (`daemon/src/storage/repositories/pairing-request-repository.ts`); phone rows are
  unchanged.
- The `/join` routes never call the shared limiter's `fail`, on creation or on a refused
  completion. `/pair` and `/pair2` share one limiter that locks all pairing for 15 minutes
  after 20 failures an hour (`daemon/src/lib/pairing/pairing-limiter.ts`), so join traffic
  must not count. Two separate facts about completion: only the bound key can complete,
  and a request grants once; but every attempt, valid or not, costs a signature check. So
  `/join` has its own per-minute bound on completion attempts, apart from the shared
  limiter.
- Approval is refused for synthetic identities (`local-rpc:*`, `agent-read:*`) on the web
  routes, as today. The terminal path goes through its own operation, gated by
  `terminalMayApprove`.

Residual limits, accepted:

- A blind pick succeeds one time in three. The pick makes the approver look; it cannot
  stop one who trusts a relayed QR code and match code together.
- Over plain HTTP on a non-loopback address, an on-path attacker sees the match code, the
  proof and the resulting cookie, as with every cookie today. Treat HTTP as safe only on
  loopback or a trusted network such as a tailnet.
- Reachable callers can fill the join cap. It bounds storage; it does not reserve a slot
  for a real browser.

## What goes away

The typed-code form on the browser pairing page, once the join page ships. `POST /pair`
still accepts human codes, including from a browser; the desktop connect flow in
`docs/design/first-run-setup.md` uses it. `hyperneo pair` stays for phones, native clients
and daemon, relay and agent codes.

## Change plan

Each slice is one PR from `dev`, failing tests first.

1. **Daemon: join requests and the gate.** `/join` routes outside the v2 flag; rows marked
   as joins, never first-device; the match code; the one approval gate; every `/pair2`
   reader and writer scoped to phone rows; the cap, the completion bound, row deletion,
   and the cookie on completion.
2. **Daemon and CLI: terminal approval.** A `device.pair.join.approve` operation and
   `hyperneo devices approve`.
3. **Web: the join page.** Match code, QR code off loopback, polling, renewal on expiry.
   Requires the `/setup` page and first-device `hyperneo open` from slices 2 and 3 of
   [first-run setup](first-run-setup.md) before the join page directs new owners there.
4. **Web: approve link and cards.** `/join/approve` and the three-choice card.
5. **CLI: extend `hyperneo open` for later devices.** Add the short-lived local link and
   redeem it on the existing `/setup` page.
6. **Delete:** the typed-code form on the browser pairing page.

Acceptance:

| Case | Expected |
|---|---|
| New browser, a paired phone scans its QR code and picks the right match code | the browser is in within one poll |
| New browser, a paired browser picks the right match code | the browser is in |
| The same with the wrong match code | the request is denied; the new page shows a fresh request |
| `/pair2` status, pending, approve, deny, cancel or complete on a join row, with the v2 flag on | not found; not listed; refused |
| Many bad join completions in a minute | the `/join` bound refuses the excess; code pairing still works |
| New browser while the first-device window is open | no join request; the page says to run `hyperneo open` |
| New browser on a loopback origin | no QR code; card and terminal approval work |
| New browser, `hyperneo devices approve` over SSH, terminal approval on | the browser is in |
| The same with terminal approval off | refused |
| Another browser that knows only the request id calls complete | refused |
| `hyperneo open` on the daemon's machine | the default browser opens signed in |
| The same link redeemed twice, after 60 seconds, or after a reset | one grant; then refused |
| New daemon, `hyperneo open` | the setup link grants the owner |
| Forty join requests and forty bad completions in a minute | the cap holds; `hyperneo pair` codes still redeem |
| Join requests made and completed for an hour | ungranted join rows never exceed the cap; completed joins leave no row |

## Out of scope

Accounts and passwords. The phone app's handling of the approve link is a change in the
phone app; until then its user scans with the phone's camera and approves in its browser.
