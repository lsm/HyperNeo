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

The daemon creates no new fact. `neo_questions` already records each answer
(`answer`, `answered_by`, `answered_at`) in one transaction. A record is a
read of that row. Questions that Neo resolved itself (`answered_by` null) are
left out.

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

The daemon applies the predicate to `answeredCards`. Clients apply the same
predicate to the open rows they project from `todoAsks`, using the ask's
`sessionId` and `parentId` already in each entry.

## The preview

`neo.snapshot` and `neo.open` share one result schema. It gains an optional
field, filled only for human callers (no device kind, or kind `human`). Relay,
daemon and agent callers never receive it, even though relays may call
`neo.snapshot`.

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

- Bounds: every string is cut to the stated length; `value` is at most 80
  characters, and a typed reply at most 200. A record serializes to at most
  1 KiB, so the field is at most 32 KiB at 30 records. The schema enforces
  these limits.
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
- Read cost: a partial index on `neo_questions(answered_at DESC, id DESC)
  WHERE answered_by IS NOT NULL` (index-only migration, no new fact). The
  verify journey checks `EXPLAIN QUERY PLAN` on a synthetic history of 10,000
  answers and expects no full scan.

## One view of open and answered

Clients reconcile by question ID. When a question ID is in `answeredCards`,
its open row is hidden even if the same snapshot still lists it open. The
daemon also reads `answeredCards` in the same synchronous read that loads the
open asks, so the usual snapshot carries both from one state. A card that
appears answered never shows open again in that view.

## Silent style and formatter

The record reuses the closed card-reply line: one plain line, no bubble, faint
text color: `问：<question> · 你选了：<answer>`.

One formatter decides both parts. Web and daemon share it from
`packages/shared`; iOS and Android port it with the same fixture table.

- Question: the localized question text (`textCodes`, else `text`).
- `yesno`: `yes` maps to `yesLabel`, else the localized Confirm; `no` maps to
  `noLabel`, else the localized Cancel. This applies whether the answer came
  by button or in chat, matching the card's own buttons. Never a raw `yes` or
  `no`.
- `choice`: each pick shows as `<index> (<localized option>)`, the option
  localized through its `code` the way the card button does. A pick with no
  index shows its text.
- `start`: the selected todo titles.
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
  the localized option, not the code; an unlabeled yes/no answered in chat
  shows Confirm/确定, not `yes`; a todo picker shows titles; a reply shows the
  typed text.
- **Isolated daemon journey**
  (`.claude/skills/verify/journeys/answered-card-records.md`): seed open cards
  on the root ask, a child ask and a goal card, plus one in another Neo
  conversation. Answer A by button, post a human message, answer B (child ask)
  by button, answer C, a reply card, by quoting it in chat. `neo.snapshot`
  returns A, B and C in order, each once; the other conversation's answer and
  a Neo-resolved question are absent.
- **Bounds and relays:** a snapshot with 30 maximum-size answers stays within
  32 KiB; the same call as a relay device returns no `answeredCards`.
- **Recent only:** with 31 answers, including two sharing the cutoff
  `answered_at`, the 30 by `(answered_at, id)` show; "Load earlier" and a
  reload keep the same set and order.
- **Web screenshots, en and zh-Hans:** A's line before the human message,
  B's after it, faint with no bubble; clicking B opens it in Work; a reload
  keeps them; C's card-reply shows one line, not two.
- **iOS and Android:** the same flow through each app's verify skill (Android
  once its chat timeline exists).
