# One authorization for a desktop task

Status: Design proposal; human approval is required before implementation.

Ordering something on a website took about a dozen approval cards. The human wants
two: one to start the work and one to pay. This design lets the starting card
authorize the whole task, and keeps a separate card for the payment.

## Why there are so many cards today

The starting card records which apps a task may use. It does not record what the
worker may do in them, so every later decision rests on labels and keys:

- `desktop_action_guard.rs` refuses a click when the label starts with a word such
  as Confirm, Submit, Book or Pay, and Return in most text fields. "Confirm email"
  and "Confirm payment" look the same to it.
- `worker-guidance.md` tells the worker to ask for each booking, account change and
  commitment, even when the human has just approved that work.
- A card is tied to the whole window it was read from. When other text on the page
  changes, the card is replaced and the human has to decide again.

A `step` card (one approval for up to five inputs) lowers the count but still asks
in the middle of the work.

## What the human sees

A starting card that lists apps gets one more choice:

| Step | Whole task (default) | Step by step |
| --- | --- | --- |
| Fill forms, move between pages, confirm an email address | no card | today's rules |
| Sign in or fill a card with 1Password | no card | no card |
| Pay | one card | one card |
| Delete, send a message to someone, change an account, accept terms on their own | a card | a card |
| Use a site the starting card does not list | a card | today's rules |

The card names the apps and the sites, and says in one line that payment will be
asked for separately. CAPTCHAs stay with the human. The Mac's own app dialog does
not change.

Payment always asks in this version. A later change may let the human set an amount
limit on the starting card; it is not part of this design.

Step by step must stay usable too. It asks at the sensitive buttons, so an ordinary
order takes two or three cards more than Whole task. It must never ask twice for the
same button because of our own faults; see the next section.

## One button, one card

These rules apply to both choices. Each removes a cause of the repeated cards.

- **Completed check.** A passed todo check no longer closes an open approval (#13894).
- **Changed page.** The host already matches a `step` card by site, page title and
  button. The daemon stops comparing the rest of the window for these cards, finds the
  button again and presses it. If the site, title or button differs, the worker asks
  again. Confirming an email address, phone number or code uses a `step` card.
- **Target out of view.** A click on a 1Password suggestion outside the visible part of
  its popup did nothing, and the approval was spent. Before a card opens, the daemon
  checks that the target lies inside the visible area. Otherwise it returns
  `target_not_visible`, and the worker scrolls and reads again. No card is shown.
- **Filling is not paying.** Choosing a 1Password suggestion commits nothing, so the
  worker guidance no longer asks for a card there. The human's sign-in and payment
  preferences still apply.

## Where the choice is stored

Each entry in a matter's `desktop_apps` gains two optional fields. No column or table
is added.

- `sites`: host names, on browser entries only. `neo.matter.propose` takes them as
  `desktopSites` and the card shows them. An entry covers that host and its
  subdomains. Single-label names, IP addresses and schemes are refused.
- `inputs: 'task'`: written when the human chooses Whole task.

`neo.question.answer` takes an optional `desktopInputs: 'task' | 'step'` with the yes
to such a card. The daemon writes it in the transaction that opens the matter. Only a
human button answer can set it: Neo, a worker or a chat reply cannot. If the field is
missing, as from an older client or on a matter approved earlier, the task is step by
step.

The daemon reads the entry on every desktop call through the same query as app
consent. Nothing is cached, so the authorization ends when the matter closes, the
todo finishes or the human stops it.

## What the host decides

For a Whole task, the daemon sends `taskGrant: { sites }` with each call. The worker
cannot supply it. The host applies it in `preflight`, after the app check and before
the input. Reads are not affected.

1. **Site.** For input to web content in a browser, read the window's address as the
   `step` grant does. Anything but HTTPS on a listed host returns `site_not_approved`.
   An address that cannot be read counts as not listed. The browser's own address bar
   and tabs stay usable, so the worker can navigate.
2. **Always a card.** Labels that pay, buy, order, transfer, send, delete, remove or
   accept, in both languages the guard knows, return `action_needs_card` as today.
3. **Covered by the task.** Confirm, Submit and Book labels, and Return in a field,
   proceed unless the page shows payment evidence.
4. **Payment evidence.** The window contains a card number, expiry or security code
   field, or a total or amount due next to a money value. Then any button that commits
   (the words above, plus complete, reserve, checkout, subscribe and place, anywhere in
   its label) needs a card. Labels that only confirm an email address, phone number or
   code are exempt, because order summaries often sit beside them.
5. **Incomplete read.** If the window read is truncated or degraded, the steps in 3
   need a card.

The word lists and the evidence check are pure functions over the window read. They
live in a new `desktop_task_grant.rs`, so the guard file does not grow a second policy.
Without `taskGrant` the host behaves exactly as now.

When a page changes before a covered input, the host returns `stale_revision`. The
worker reads the page again and continues. No card is involved.

## The payment card

`question.action` with kind `payment` gains `payment: { merchant, amount, method }`,
and the card shows these three first. Before the card opens, the daemon checks them
against the window read:

- the site must be HTTPS and is shown next to the merchant name;
- the amount must appear on the page, otherwise `payment_amount_not_visible`;
- the method is marked "not shown on the page" when its last four digits are absent.
  Card forms often sit in a protected frame the read cannot see.

At approval the daemon reads the window again. It compares the site, the button's role
and label, every money value on the page, and the method when it was visible. If they
match, it finds the button again and presses it once, even if a timer or an
advertisement changed. If one differs, the old card closes and a new one states what
changed. Comparing every money value, not just the total, means a new fee also asks
again. Two buttons with the same role and label return `target_unverified`.

This replaces the whole-window comparison for payment cards. Send, delete and account
cards keep it. The ten-minute expiry and the rule against retrying an input
with an unknown outcome do not change.

## Adding a site during the work

Sign-in pages and payment pages often live on another host. The worker sends a `site`
action card with the host and the reason. Approval adds the host to the matter's
browser entry and sends no input. Neo should list the sites it expects up front, so
this card stays rare.

## What this does not protect against

- A label can lie. A site that calls its payment button "Next" and shows no total or
  card field is not caught. The worker is still told to ask before paying.
- The address is the top-level page. Content in an embedded frame counts as part of it.
- Listing a host shared by many owners covers all of its subdomains. The human sees the
  host on the card.
- Non-browser apps have no site, so only steps 2 to 5 apply there.

## Not in scope

- Payment without a card, or an amount limit.
- Remembering the choice for later tasks.
- Revoking an app permission on the Mac (see #11404).

## Alternatives considered

- **Longer `step` plans.** The worker cannot list every input before it has seen the
  pages, so a plan breaks at the first surprise and asks again.
- **Let the worker decide what counts as payment.** The model would then authorize
  itself. It still asks early, but the host is the check.
- **Authorize by time.** The risk depends on the task, not on how long it has run.

## Change plan

Each slice is one PR from fresh `dev`. Slices 1 and 2 fix repeated cards on their own,
so they come first. The choice itself reaches the human in slice 6.

1. **One button, one card.** The `step` comparison, the visible-target check and the
   1Password guidance.
   Estimate: 5 files, 150 lines, 190 test lines.
2. **Payment card.** The `payment` facts, the two checks and the card layout.
   Estimate: 7 files, 240 lines, 250 test lines.
3. **Record the choice.** `NeoDesktopApp` fields, `desktopSites` on the proposal, the
   card text, `desktopInputs` on the answer and the write when the matter opens.
   Estimate: 8 files, 190 lines, 220 test lines.
4. **Host rules.** `desktop_task_grant.rs` and its call from `preflight`; `taskGrant`
   in the request. No daemon sends it yet.
   Estimate: 3 files, 270 lines, 280 test lines.
5. **Site card.** The `site` action and its write.
   Estimate: 5 files, 120 lines, 140 test lines.
6. **Turn it on.** The daemon sends `taskGrant`; the web card offers the choice with
   Whole task selected; Neo and worker guidance change to match. The daemon offers the
   choice only when the connected host reports support for `taskGrant`.
   Estimate: 9 files, 180 lines, 200 test lines.

The native iOS app needs the same choice on its card. Until it has one, its answers
mean step by step.

## Proof

- Unit tests for each host rule, in both languages, including a "Confirm" button with
  and without a total on the page, and a truncated read.
- A local shop page driven by a real worker and the desktop app: sign in, fill the
  form, confirm the email, choose a card, pay. Expect exactly two cards.
- The same page with a fee added after the payment card opens: expect a new card that
  names the change, and no payment from the old one.
- The same page redirecting to an unlisted host: expect no input there before its card.
- The same order step by step, with a timer changing the page and the 1Password
  suggestion out of view at first: expect at most five cards in all, and none repeated.
- An answer without `desktopInputs`: expect step by step.
