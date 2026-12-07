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

There is one join page. Every new browser shows the same thing: a Request to join button,
then a match code, a QR code when the phone can reach the address, and a countdown while it
waits. What differs is who approves.

**1. The browser asks to join.** An unpaired browser opening HyperNeo shows a Request to
join button; pressing it creates a join request under new `/join` routes. A join request is a `pairing_requests` row marked as a
browser join, bound at birth to a key the browser makes with WebCrypto Ed25519. Every transport the
join routes admit (loopback HTTP or HTTPS) is a secure context, so `crypto.subtle` is
there; the private key is generated non-extractable, and `exportKey('raw')` gives the
32-byte public key the daemon's `verifySignature` expects (`pair-request-v2.ts`), with no
new web dependency. WebCrypto Ed25519 ships in Chrome and Edge 137, Firefox 129 and Safari 17;
an older browser gets a page that says it is too old and points to `hyperneo open --print`. The browser keeps the private key in memory, polls
for its state, and completes once approved with a signed join proof over
`join-complete:<requestId>:<bindNonce>:<secretHash>`, where `secretHash` is the SHA-256 of
the device secret the browser made (see Safety); the phone proof (`proofMessage` in
`pair-request-v2.ts`) covers only the request id and nonce, so it is not reused. Completion sets
the device cookie, as `answerPaired` does for `/pair`. Only the browser holding the key can
finish, so seeing the QR code or the request id is not enough. When the request expires,
the page says so and offers Request again; it never makes a new request by itself.

A join request is never a first-device request. While the first-device window is open
(a new daemon, or an open `hyperneo devices reset-human`), creation is refused and the page
says to run `hyperneo open` on the daemon's machine. Otherwise an unauthenticated visitor
could complete its own request as owner (`decidePairingComplete` in
`daemon/src/lib/pairing/pair-request-v2.ts` grants first-device rows with no approval).

The `/join` routes reuse the v2 table and signature check, with their own join proof, but are not behind `HYPERNEO_PAIRING_V2`,
which today gates all of `/pair2` (`daemon/src/app.ts`).

**2. The page shows a match code, and a QR code when it can.** The match code is four
letters derived from the request and its binding nonce with the shared confirmation-code
alphabet (`shared/pair-confirm-code`). The QR code is `<origin>/join/approve#<requestId>`
on the page's own origin; it only opens the request, and approval still needs the code. On
a loopback origin there is no address a phone can reach, so the page shows no QR code and
points to the card and terminal paths. Both the join page and every approval screen show
the time left.

**Remote joins need HTTPS.** The daemon serves plain HTTP; remote HTTPS comes from a
local proxy such as `tailscale serve`, which forwards over loopback. Headers alone prove
nothing, so the server decides the transport from the connection and one setting:

- *Remote (HTTPS).* The request counts as HTTPS only when its peer is loopback, its Host is
  one of the configured trusted HTTPS origins (`hyperneo` config; `hyperneo pair` already
  finds the tailnet HTTPS name from `tailscale serve status`), and it carries
  `X-Forwarded-Proto: https`. Forwarding headers are read only from that trusted proxy,
  and only a proxy that discards any forwarding headers the client sent and sets the
  scheme from its own inbound connection may be configured as one. Setting a trusted
  origin is the owner's statement that the proxy does this.
- *Local (HTTP).* Plain HTTP is allowed only when the peer is loopback, Host is a loopback
  authority (`localhost`, `127.0.0.1` or `[::1]` with the daemon's port), and the request has
  no `Forwarded` or `X-Forwarded-*` header. A loopback peer alone does not prove the
  browser is local, because a proxy also connects from loopback.
- Anything else is refused, not only recorded. Every state-changing request must also carry
  an Origin whose scheme, host and port equal the transport decided above. The shared guard
  (`daemon/src/lib/pairing/origin-host.ts`) only records a disallowed Host today, so the
  join routes cannot rely on it alone.

Over refused plain HTTP no join request exists, so `hyperneo devices approve` has nothing to
approve. The page says to open HyperNeo on its HTTPS address, or, with terminal access to
the daemon's machine, to run `hyperneo open --print` and open the link through an SSH port
forward (see 4).

**3. Anyone paired can approve, three ways, one gate.** One pure gate decides all three:
the approver is an active human device, or the terminal while terminal approval is allowed
(`terminalMayApprove`); the request is an unexpired, uncancelled join made after the last
`hyperneo devices reset-human` (`human_device_resets.reset_at`); and the human typed the
right match code. Completion checks the same generation again. The reset transaction
already cancels every ungranted request, approved or not (`cancelOpenRequests`), so a
request from before the reset can never complete, and one made after it joins normally. The approver sees
the requester's address and browser and the time left, and types the four letters shown on
the browser they are setting up right now. A wrong code denies the request. No path offers
choices to pick from or approves with a bare Allow. Join rows are
handled only by the `/join` routes. From the first slice that creates them, every existing
`/pair2` reader and writer (status, pending, approve, deny, cancel, complete) is scoped to phone
rows, so no legacy path can read, list, approve, deny, cancel or complete a join row.

- *Scan.* A paired phone scans the QR code and gets the code entry. At launch this needs
  Safari already paired on the same address; when it is not, the screen says so and
  offers the card on a paired browser and the terminal path instead. A QR code can be
  relayed by photo or chat, so the scan alone proves nothing. Device cookies are per host, so the
  phone must be paired on the host the link names.
- *Card.* Every paired browser and phone gets one card that lists the pending join
  requests, each with its own code entry.
- *Terminal.* `hyperneo devices approve` lists pending join requests and asks for the
  code. It works over SSH, so a human with no paired device at hand but with access to the
  daemon's machine can still get in.

When several approvers are around, whichever acts first wins. The others' cards close.

**4. The same machine needs no approval.** `hyperneo open` asks the daemon over the local
credential for a one-time link and opens the default browser on it; the link redeems at
`/setup`. `hyperneo open --print` prints the link instead of opening a browser, and the
command prints it on its own when it cannot open one (a headless machine, an SSH session).
The operator asked for it, so the link reaches their terminal; the daemon never writes a
setup token to its logs. The link uses the address in `runtime.json`, `127.0.0.1:<port>`
for the default loopback-only daemon, so over SSH the operator forwards that port first
(`ssh -L <port>:127.0.0.1:<port> <host>`) and opens the same link in their own browser. A
daemon published over HTTPS can be opened on that address instead. The first-run setup plan owns the web page and the first-device command.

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
- Creating a join request needs no credential, so it is new unauthenticated surface. The
  join routes enforce the transport, Host and Origin themselves (see Remote joins need
  HTTPS), and three bounds apply apart from each other. A global cap on ungranted join
  requests, and a lower per-address cap on the ungranted requests one client address
  holds at once (2 against a global 16), so one address can never take more than its share
  for the whole 90-second life of its requests. The client address is the connection's
  peer, except through the trusted proxy, whose peer is always loopback: there it is the
  `X-Forwarded-For` value the proxy sets, under the same rule as the scheme (the proxy
  discards the client's own forwarding headers). A trusted proxy that sets no client
  address puts all its clients under one key; then the per-address cap protects nothing
  across them, and the fallback is `hyperneo open --print`. A per-request bound on polling, charged
  only to polls signed by the request's bound key; the approve page a QR code opens reads
  the request on the approver's own budget, so a QR recipient cannot use up the
  requester's polls. A request is made
  only by a press of Request to join, never by loading the page or by expiry.
- Join rows do not pile up. Creating one deletes expired join rows in the same
  transaction. A completed join keeps its row, marked granted with the device id, until
  its 90 seconds run out, so a browser that never received the cookie can retry. Retries
  never rotate the secret. The browser makes the device secret itself (32 random bytes),
  keeps it in memory beside the key, and sends it in every signed completion; the grant
  stores only its hash. Every completion, first or repeated, delayed or overlapping, sets
  the same cookie and touches the same device row, so whichever response arrives last
  leaves a working cookie. Completion has two paths, each one transaction, and both
  first check the signature and that the sent secret hashes to the signed `secretHash`:

  - *First completion.* The join row is approved, ungranted and unexpired, and its
    generation is current. The transaction creates the device row with that hash, marks
    the row granted with the device id, and sets the cookie. It runs once: a second
    attempt finds the row granted and takes the retry path.
  - *Retry.* The join row is granted and unexpired, its generation is current, its device
    is not revoked, and the sent hash equals that device's stored `secret_hash`. It
    changes nothing and sets the same cookie.

  Anything else sets no cookie and changes nothing. A revoke or a reset during the window
  therefore wins over any later retry. Once the row expires, a browser that still has no cookie presses Request again. A device that never
  connected shows no `last_seen_at` in `hyperneo devices` and is removed with `hyperneo
  devices revoke`. The device row keeps the fact after the join row is gone. Nothing deletes `pairing_requests` rows today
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

- Typing the code makes the approver read the new browser; it cannot stop one who types a
  code someone relayed to them with the QR code. The prompt says to use the code from the
  browser they are setting up right now.
- Requiring HTTPS closes remote joins over plain HTTP, including on a tailnet without an
  HTTPS name; those users join through `hyperneo open --print` and an SSH port forward.
- The per-address cap stops one address from filling the global cap, so a browser
  elsewhere can still ask. Behind a NAT, or a trusted proxy that sets no client address,
  many browsers share one address and one share, and many addresses together can still fill the global cap; then the
  remedy is `hyperneo open` or asking again once requests expire.
- A local proxy the owner set up that forwards outside traffic as plain loopback requests,
  rewriting Host to a loopback name and dropping forwarding headers, looks local. The daemon
  cannot tell it apart; the owner's proxy setup is trusted.

## What goes away

The typed-code form on the browser pairing page, once the join page ships. `POST /pair`
still accepts human codes, including from a browser; the desktop connect flow in
`docs/design/first-run-setup.md` uses it. `hyperneo pair` stays for phones, native clients
and daemon, relay and agent codes.

## Change plan

Each slice is one PR from `dev`, failing tests first.

1. **Daemon: join requests and the gate.** `/join` routes outside the v2 flag; rows marked
   as joins, never first-device; the match code; the one approval gate; every `/pair2`
   reader and writer scoped to phone rows; the transport, Host and Origin checks; the global
   and per-address caps, the polling and completion bounds; row deletion; and the cookie on
   completion.
2. **Daemon and CLI: terminal approval.** A `device.pair.join.approve` operation and
   `hyperneo devices approve`.
3. **Web: the join page.** Request to join, match code, QR code off loopback, countdown,
   polling, Request again after expiry, and the HTTPS notice.
   Requires the `/setup` page and first-device `hyperneo open` from slices 2 and 3 of
   [first-run setup](first-run-setup.md) before the join page directs new owners there.
4. **Web: approve link and cards.** `/join/approve` and the grouped card, each with code
   entry and time left.
5. **CLI: extend `hyperneo open` for later devices.** Add the short-lived local link and
   redeem it on the existing `/setup` page.
6. **Delete:** the typed-code form on the browser pairing page.

Acceptance:

| Case | Expected |
|---|---|
| New browser, a paired phone scans its QR code and types the right match code | the browser is in within one poll |
| New browser, a paired browser types the right match code on the card | the browser is in |
| The same with a wrong match code | the request is denied; the new page offers Request again |
| A new browser loads the join page, or its request expires | no request is made until Request to join or Request again is pressed |
| Join request over plain HTTP on a non-loopback address | refused, no request row; the page points to the HTTPS address and to `hyperneo open --print` with an SSH port forward, not to `hyperneo devices approve` |
| Join request with a Host that is not loopback or allowed, or an Origin that differs from the request's scheme, host or port | refused, not only recorded |
| A request approved but not completed, then `hyperneo devices reset-human` | completion is refused |
| `hyperneo devices reset-human`, then `hyperneo open` finishes owner setup, then a new browser's join request, approved from the owner's browser and completed | the browser joins |
| A proxy forwards outside plain HTTP to the daemon over loopback, with forwarding headers or a non-loopback Host | refused |
| An outside client connects to the trusted proxy over plain HTTP and sends its own `X-Forwarded-Proto: https` | the proxy replaces it with `http`; refused |
| A loopback request with Host set to the trusted HTTPS name but no `X-Forwarded-Proto: https` | refused |
| The phone scans but is not paired on that address | the screen says so and offers the card and the terminal |
| `/pair2` status, pending, approve, deny, cancel or complete on a join row, with the v2 flag on | not found; not listed; refused |
| Many bad join completions in a minute | the `/join` bound refuses the excess; code pairing still works |
| New browser while the first-device window is open | no join request; the page says to run `hyperneo open` |
| New browser on a loopback origin | no QR code; card and terminal approval work |
| New browser, `hyperneo devices approve` over SSH, terminal approval on | the browser is in |
| The same with terminal approval off | refused |
| Another browser that knows only the request id calls complete | refused |
| `hyperneo open` on the daemon's machine | the default browser opens signed in |
| `hyperneo open --print` over SSH to a new loopback-only daemon, then the printed link through `ssh -L` | the operator's own browser finishes owner setup; the daemon log has no setup token |
| The same link redeemed twice, after 60 seconds, or after a reset | one grant; then refused |
| New daemon, `hyperneo open` | the setup link grants the owner |
| Forty join requests and forty bad completions in a minute | the cap holds; `hyperneo pair` codes still redeem |
| One address makes forty join requests in a minute while another browser asks | the first address holds at most 2 open requests; the other browser gets a request and joins |
| A browser without WebCrypto Ed25519 opens the join page | no request; the page says the browser is too old and points to `hyperneo open --print` |
| Someone with the QR code polls the request many times | the requester's own polls still succeed |
| Two browsers join through the same real HTTPS proxy; one uses up its per-address cap | the other still makes a request and joins |
| A grant commits but the completion response never reaches the browser | a retry with the same key within 90 s signs in with one device row; after expiry `hyperneo devices` shows an unused device with no last seen time and `hyperneo devices revoke` removes it |
| `hyperneo devices revoke`, or `hyperneo devices reset-human`, during the retry window, then a retry | no cookie is set, the device stays revoked, and its secret does not authenticate |
| Two overlapping completions from the same browser, the first response delayed until after the second | the browser ends with a working cookie and there is one device row |
| A retry, signed with the bound key, that carries a different device secret | no cookie is set; the device row and its stored hash are unchanged |
| A completion whose secret does not hash to the signed `secretHash` | refused; nothing changes |
| One browser polls its request many times a second | the poll bound refuses the excess; creation and completion are unaffected |
| Join requests made and completed for an hour | ungranted join rows never exceed the cap; completed joins leave no row once their 90 seconds pass |

## Out of scope

Accounts and passwords. The phone app's handling of the approve link is a change in the
phone app; until then its user scans with the phone's camera and approves in its browser.
