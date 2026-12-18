# Keep a record of each answered card in the Neo chat

Open cards show in the Neo chat on web and iOS. When the human answers one
(by button or in chat), the card leaves the chat and nothing takes its place.
Neo learns the answer from a system note in its own session, but that note is
a hidden input, so the human sees no trace of it. The only visible trace today
is the faint card-reply line ([card reply in card](neo-card-reply-in-card.md)),
and that line appears only for cards that replied to a human message, once per
question.

**Decision:** every human answer leaves one faint line in the chat timeline,
placed at the time of the answer. Three cards answered at different moments
leave three lines, each where the conversation stood when that card was
answered. The daemon serves a short, bounded preview of the recent answers to
human clients. Web, iOS and Android render them. The full card stays behind
the existing Work read.

## The fact

`neo_questions` records each answer (`answer`, `answered_by`, `answered_at`)
in one transaction. A record is a read of that row. Questions that Neo
resolved itself (`answered_by` null) are left out. The [timeline
reader](one-query-design.md#one-history-statement) uses the derived `scope`
column on that same row to seek eligible answers.

## Which cards belong to this conversation

The chat shows open cards from the unscoped Work snapshot, so cards on child
asks and goal cards that reuse an existing ask appear there too. One predicate
decides membership for both open and answered cards:

- A card belongs to the conversation when its ask family (the ask, or its
  parent when it has one) has `session_id` equal to the conversation's root
  key `neo:<conversationId>`, or a session that is not a Neo conversation
  (worker and goal asks surfaced to the human).
- Asks whose family belongs to a different `neo:` conversation are excluded
  from both lists.

The snapshot resolves the predicate at read time, reading the parent row even
when it is outside the snapshot's ask page. It applies it to `answeredCards`
and marks each `todoAsks` entry with `inConversation`. Clients show an open
row only when its entry is marked. The timeline applies the same predicate
through the stored conversation or shared scope. A standalone answer uses
its own session.

## The preview

`neo.snapshot` and `neo.open` share one result schema. It gains an optional
field that only authenticated human RPC callers receive: `source` is `rpc`,
and the device kind is `human`, or the caller is the local web client (no
device and no client ID; an RPC client ID without a device is already refused).
MCP callers, Neo agents included, and relay, daemon and agent devices never
receive it.

RPC snapshot calls share one in-flight build per project. The shared build
always reads the answers; each caller's gate runs after that build resolves,
and a caller that is not human gets a copy without the field. The gate is
per response, so the order in which a human and a relay join the shared build
does not matter.

```ts
answeredCards?: {
  questionId: string;
  askId: string;
  answeredAt: number;
  answeredBy: 'button' | 'chat';
  kind: 'yesno' | 'choice' | 'reply' | 'start';
  text: string;                 // first line, at most 120 characters
  textCodes?: NeoStatusCode[];
  yesLabel?: string;            // yesno only, at most 40 characters
  noLabel?: string;             // yesno only, at most 40 characters
  picked: {                     // what the human chose, at most 5 items
    value: string;              // option text, todo title or typed text
    index?: number;             // choice: 1-based option position
    code?: NeoStatusCode;       // choice: that option's localization code
  }[];
  more: number;                 // picked items left out after the first 5
}[];
```

- Bounds: strings are cut by code point to the stated lengths; `value` is
  at most 80 characters, and a typed reply at most 200. Each record must also
  fit 1,024 bytes of UTF-8 JSON, so the field stays under 32 KiB at 30
  records.
- Fitting: the daemon fits each record before it returns. While it is over
  1,024 bytes, it drops, in order: localization codes with their params
  (`textCodes` and each pick's `code`, falling back to the plain text the
  card stores), trailing picks (counting each in `more`, keeping at
  least one), and then shortens `text` and the remaining `value` one code
  point at a time. It never drops `questionId`, `askId`, `answeredAt`,
  `answeredBy` or `kind`, so the answer stays identifiable and `more` stays
  exact. The result schema checks only types and character limits, so one
  long answer never rejects the whole snapshot.
- Nothing else ships: no documents, other option text, details, artifacts,
  provenance or references. A tap opens the card through the existing Work
  read by question ID.
- Cache: clients keep `answeredCards` in memory only. A client that writes
  snapshots to a launch or offline cache drops the field first.

## Recent only

The chat shows the newest 30 answers. That is the whole contract; older
answers live in Work, not in chat history.

- Selection: `ORDER BY answered_at DESC, id DESC LIMIT 30`. Display order is
  the reverse, `(answeredAt, questionId)` ascending, so ties are stable.
- A record older than the oldest loaded message stays hidden until "Load
  earlier" reaches it, like wakes. "Load earlier" never brings back an answer
  that fell out of the 30.
- The snapshot uses the partial `neo_questions(answered_at DESC, id DESC)`
  index for answered rows and resolves membership during the walk. The timeline
  seeks by `(scope, answered_at DESC, id DESC)` and compares its newest 30
  eligible answers with the snapshot in Verify.

## One view of open and answered

Clients reconcile by question ID. When a question ID is in `answeredCards`,
its open row is hidden even if the same snapshot still lists it open. The
daemon also reads `answeredCards` inside the repository `snapshot` read that
loads the open asks. That read is one gateway call, run in one read
transaction, so the snapshot carries both from one state. A card that
appears answered never shows open again in that view.

## Silent style and formatter

The record reuses the closed card-reply recap: plain text, no bubble, faint
text color, `问：<question>` with `你选了：<answer>` on its own line below.

One formatter decides both parts. Web and daemon share it from
`packages/shared`; iOS and Android port it with the same fixture table.

- Question: the localized question text (`textCodes`, else `text`).
- `yesno`: a stored `yes` maps to `yesLabel`, else the localized Confirm; a
  stored `no` maps to `noLabel`, else the localized Cancel. This applies
  whether the answer came by button or in chat, matching the card's own
  buttons. Never a raw `yes` or `no`. Any other stored value is a free-text
  chat reply on an older yes/no card and shows as that typed text, the same
  as a `reply` card, so the line never claims a confirmation or cancellation
  the human did not give.
- `choice`: each pick shows as `<index> (<localized option>)`, the option
  localized through its `code` the way the card button does. A pick with no
  index shows its text.
- `start`: the selected todo titles. The read takes `kind` from the stored
  row, before Work's projection turns `start` into `choice`.
- `reply`: the human's typed text.
- Multiple picks join with the localized list separator, with `+<more>` when
  some were left out. An empty pick shows the localized None.

## Tap and the card-reply line

Tap: the line opens the card in Work by question ID, as the open chat-question
row does. If the card is gone from Work, the result is the same as that row.

A `cardReply` publication's "answered" line is skipped only while that
question's record is rendered. Its quote anchor stays on the publication, so
quote jumps still land there. When the record is not rendered (hidden before
the loaded range, or past the 30), the line shows as today. Held and withdrawn
lines are unchanged.

## Clients

- **Web:** `public-conversation.ts` adds an `answer` entry kind from
  `snapshot.answeredCards`, with the same `from` filter as wakes; on a time
  tie it sorts after other kinds. It applies the membership predicate and the
  question-ID reconcile to open rows. `NeoPublicConversation.tsx` renders the
  line as a button through the shared formatter.
- **iOS:** decode the field as optional, keep it out of the launch cache, add
  an answer timeline item merged by time with notice groups, render it with
  the card-reply line view and tap into Work. Same predicate, reconcile and
  card-reply skip. The item never anchors the chat window.
- **Android:** the chat slice that renders notice groups renders the field
  with the same rules.

## Localization

No new strings. Web reuses `chat.cardReplyAsked`, `chat.cardReplyChose`,
`question.confirm`, `question.cancel`, `question.none` and `list.separator`.
iOS and Android use their existing equivalents.

## Slices

1. Daemon and shared: the read, the index, the human-only field with its
   bounds, and the shared formatter with its fixture table.
2. Web: entry kind, predicate, reconcile and card-reply skip.
3. iOS, then Android within its timeline slice.

## Acceptance

- **Formatter fixtures, en and zh-Hans:** a choice with a coded option shows
  the localized option, not the code; an unlabeled yes/no answered `yes` in
  chat shows Confirm/确定, not `yes`; a yes/no answered in chat with "Only
  after the checks pass" shows that text, not Confirm; a todo picker shows
  titles; a reply shows the typed text.
- **Fitting:** a record with a 120-character Chinese question, five
  80-character Chinese picks and long localization params fits 1,024 bytes
  with its IDs intact and an exact `more`; 30 such records fit 32 KiB and
  the snapshot validates.
- **Isolated daemon journey**
  (`.claude/skills/verify/journeys/answered-card-records.md`): seed open cards
  on the root ask, a child ask whose parent is off the snapshot's ask page,
  and a goal card on a reused goal ask, plus one in another Neo conversation. Answer A by button, post a human message, answer B (child ask)
  by button, answer C, a reply card, by quoting it in chat. `neo.snapshot`
  returns A, B and C in order, each once; the other conversation's answer and
  a Neo-resolved question are absent.
- **Callers:** a human and a relay joining one in-flight snapshot, in both
  orders, get the field and no field respectively; an MCP call gets no field.
  The iOS launch cache, once shipped, encodes without the field.
- **Recent only:** with 31 answers, including two sharing the cutoff
  `answered_at`, the 30 by `(answered_at, id)` show; "Load earlier" and a
  reload keep the same set and order.
- **Web screenshots, en and zh-Hans:** A's line before the human message,
  B's after it, faint with no bubble; clicking B opens it in Work; a reload
  keeps them; C's card-reply shows one line, not two.
- **iOS and Android:** the same flow through each app's verify skill (Android
  once its chat timeline exists).
