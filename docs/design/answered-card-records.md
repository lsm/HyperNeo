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
answered. The daemon serves these records in the snapshot. Web, iOS and
Android render them.

## The fact

The daemon creates no new fact. `neo_questions` already records each answer
(`answer`, `answered_by`, `answered_at`). A record is a read of that row,
ordered by `answered_at`. Nothing new is written, and there is no migration.

`neo.snapshot` (RPC callers only, like `wakes`) gains:

```ts
answeredCards?: {
  askId: string;
  askTitle: string;
  question: NeoQuestionEntry;
  todoTitles: Record<string, string>;
}[];
```

- The rows are questions with `answered_by IS NOT NULL` whose ask belongs to
  the current Neo conversation session (`neo_asks.session_id`). Questions that
  Neo resolved itself (`answered_by` null) are left out.
- The snapshot carries the newest 30 by `answered_at` (the cap `wakes` already
  uses, `NEO_SESSION_MESSAGES_SHOWN`), sent oldest first.
- `question` is the same projection `todoAsks` uses, so `textCodes` and
  `optionLabels` localize the same way.
- `todoTitles` holds titles only for the todo IDs in the answer, so
  todo-picker answers show names instead of IDs.

The record appears on the same snapshot refresh that takes the card out of
the chat.

## Ordering

The record's time is `answeredAt`. Clients merge records the way they merge
wakes and notice groups. A record with `answeredAt` earlier than the oldest
loaded message waits until "Load earlier" reaches it. On a time tie, records
sort after every other entry kind. Because Neo's reply comes after the answer,
the record lands at the tail of the conversation as it stood when the card was
answered. A later answer adds a later line.

## Silent style

The record reuses the closed card-reply line. It is one plain line with no
bubble, in the faint text color:

`问：<question text> · 你选了：<answer>`

The answer label uses the existing rule: yes/no button labels (or
确认/取消), labelled options for choice questions, todo titles for todo
pickers, and the typed text for chat answers.

Tap: web and iOS can already open a card in Work by question ID (the open
chat-question row does it; web passes `neo-ref-question-<id>`). The line
calls the same thing. If the card is no longer
in Work, the result is the same as the existing chat-question tap.

When a `cardReply` publication's question has a record in the timeline, its
"answered" faint line renders nothing, so the answer shows once, at the time
it was given. Held and withdrawn card-reply lines stay as they are.

## Clients

- **Web:** in `public-conversation.ts`, add an `answer` entry kind built from
  `snapshot.answeredCards` with the same `from` filter as wakes. Its rank is
  last. `NeoPublicConversation.tsx` renders it with the `CardReplyLine` markup
  wrapped in a button. `neoCardReplyLines` skips "answered" lines whose
  question has a record.
- **iOS:** decode `answeredCards` as optional and add an answer timeline
  item, merged by time alongside notice groups. Render it with the existing
  card-reply line view, add a tap that opens the card in Work, and apply the
  same card-reply skip. Like notices, the item never anchors the chat window.
- **Android:** the chat slice that renders notice groups also renders
  `answeredCards` with the same rule; tap opens the card screen.

## Localization

No new strings. Web reuses `chat.cardReplyAsked` and `chat.cardReplyChose`
(问：{title} / 你选了：{answer}). iOS reuses its `Asked: …` and
`You chose: …` catalog entries. Android ports the same two strings in zh-Hans
and en.

## Slices

1. Daemon and shared: the read and its snapshot field, with a repository test
   covering a Neo-resolved question and another conversation's question.
2. Web: entry kind, rendering, and the card-reply skip.
3. iOS, then Android within its timeline slice.

## Acceptance

- **Isolated daemon journey**
  (`.claude/skills/verify/journeys/answered-card-records.md`): seed three
  open cards in the Neo conversation. Answer card A by button, post a human
  message, answer card B by button, then answer C in chat. `neo.snapshot`
  returns `answeredCards` with A, B and C in `answeredAt` order with their
  answers. A question Neo resolved itself is absent.
- **Web screenshots:** in zh-Hans, the chat shows `问：A · 你选了：…` before
  the human message and B's line after it. Each line is faint and has no
  bubble. Clicking B's line opens B in Work. After a reload the lines stay in
  place. A cardReply card answered by button shows one line, not two.
- **iOS and Android:** the same flow through each app's verify skill, with
  zh-Hans screenshots (Android once its chat timeline exists).
