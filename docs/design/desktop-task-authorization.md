# One authorization for a desktop task

The human approves a desktop task once, by the apps it may use. After that the worker opens pages,
types addresses, clicks, fills in forms and signs in without asking. It asks again only for the
last press of four things:

| Kind | Examples |
| --- | --- |
| Payment | Pay, Buy, Place order |
| Send | Send a message to someone |
| Delete | Delete, Remove, Cancel order |
| Account | Change a password, accept terms, create a key |

## Who decides

The worker states the effect of each press: `continue`, `payment`, `send`, `delete` or `account`.
It has read the pages, so its statement decides, with two checks in the Desktop host:

1. The control's own name commits, such as "Pay $42" or "Delete account". The card is of that kind
   whatever the worker stated. A link that names a payment only opens a page.
2. The page now in the window shows a payment method or an amount due, and the press finishes it:
   a button such as "Confirm" or "Submit", or Return in one of the page's own text fields. That is a payment.

Everything else goes. The host remembers nothing from earlier pages and keeps no list of sites.
A window read in part is judged by what was read and by the worker's statement. If nothing could be
read, or macOS cannot say what a press would hit, the press is refused without a card. So is Return
or Space when no control has the focus and the page has a button that would need a card.

## An approved press

A card covers one press of its kind. The host sends it only if the page could be read, the target is
still the same, and an approved payment still shows the same amount, payee and method.

## What this does not protect against

A one-time code that a page submits on its last digit, unless the worker states what it commits. Codes
are mostly typed to sign in, so typing one does not ask by itself.

A generic button such as "Next" that pays, sends or deletes, on a page that shows no payment and
that the worker states as `continue`, is pressed without a card. Asking on every such button stopped
far more ordinary work than it protected.

Text typed into a browser's address bar is not judged. A `javascript:` address typed there runs in the
page and could press a button without a card. No worker
instruction calls for one.
