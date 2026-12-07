# Put the card's buttons under the Neo message that asks for it

When Neo's reply says "press the card", the human has to find that card. Open
cards show in the chat as their own rows, placed when the card was created, so
the row can be far above the reply. `neo.publication.publish` can link
projects and artifacts, but not a card.

**Decision:** a publication may name one open card of the same conversation.
Web, iOS and Android render that card's buttons under the message. A press is
the same `neo.question.answer` call the card row makes. Once the card is
answered or retired, the message shows only the result line.

## The publish field

The draft gains one optional field:

```ts
card?: { questionId: string };   // text(160)
```

The stored publication keeps `card?: { askId: string; questionId: string }`.
The daemon fills `askId` from the question row, so clients can reuse the
card-reply read that needs both IDs. The model never sends `askId`.

One new gate in `neo.publication.deliver`, after the project-link gate, reads
the question once and refuses the whole publication:

- `unknown_card` when the question does not exist, is a standalone question
  (owned by a session, answered in the Inbox), or its ask family is not in
  this conversation. Membership is the existing predicate
  (`readNeoConversationMatterIds`, see
  [answered-card records](answered-card-records.md)); nothing new decides it.
- `card_not_open` when the question is answered, retired or held. The detail
  names its state so Neo can drop the field or ask a new card.
- `card_stale` when a human message in this conversation replied to the card
  after it was written. The card's text predates that reply, so Neo replaces
  the card before pointing at it.

The gate runs only when no publication is stored yet for the `requestId`. A
retry after a lost result keeps today's receipt rules (an identical retry
returns the stored publication, a changed one is `publication_conflict`), so a
card answered in between never refuses that retry. A refused publication is
not stored, so Neo retries it with the same `requestId`. Front publications
(`publishedBy: 'front'`) do not get the field. No other field changes, and
`card` combines with `cardReply`, `session`, links and artifacts as they
already combine.

## What clients read

No new snapshot field and no new event. The publication stream
(`neo.publication.read` plus its change notices) carries `card`. State comes
from what clients already read:

- **Open:** the question in `snapshot.todoAsks` (an entry marked
  `inConversation`), state `open`, not held.
- **Gone from the snapshot:** one `neo.ask.read` by `askId`, cached, exactly
  as the card-reply line does today (`useNeoCardReplyLines`).
- **Replaced:** follow `replacedBy` to the current question with the existing
  `currentCardQuestion` walk. If that question is open, its buttons show.

Web generalizes `cardReplyTarget` and `neoCardReplyReads` to take either
`cardReply` or `card`, so one resolver serves both.

## How each state shows

| Question state            | Under the message                                                          |
| ------------------------- | -------------------------------------------------------------------------- |
| open, not held            | The card's `QuestionBox` (buttons, reply, hold), as on the card row        |
| open, held                | The faint recap `Asked: <question>` / `Set aside` (`chat.cardReplyHeld`)   |
| answered (button or chat) | The faint recap `Asked: <question>` / `You chose: <answer>`                |
| retired with no answer    | The faint recap `Asked: <question>` / `Withdrawn` (`chat.cardReplyWithdrawn`) |
| unreadable                | Nothing extra; the message text stands alone                               |

One new string, the chip's state (`chat.cardChipOpen`: Open / 待回答). The answer
text uses the same formatter as the card-reply line and answered records:
option labels, yes/no labels, todo titles or typed text, never a raw `yes` or
an option number. The answer sits on its own line below the question.
Button-only cards (yes/no with labels, choice without reply) render exactly as
their card row does; a press records `answeredBy: 'button'` through
`neo.question.answer`, so Neo learns the answer through the same note.

One place per card. Clients reconcile by the resolved question ID, the one
reached after following `replacedBy`, the same way the card-reply line does:

- `card` and `cardReply` publications form one pool. Among loaded messages
  in it that resolve to the same question ID, the newest (highest
  publication sequence) decides. A `cardReply` publication keeps its quote
  anchor either way.
- While the resolved card is open and not held, older `card` messages,
  including ones that named a different retired card leading to the same
  replacement, show a compact chip: the card title and Open. A tap opens
  that card in Work. Once the card is answered, held or withdrawn, the chip
  disappears. Older `cardReply` messages show nothing extra, as today.
- Open card, newest is a `card` message: it renders the buttons and the
  standalone open row (`kind: 'question'` entry) is hidden.
- Open card, newest is a `cardReply`: no message renders buttons; the open
  row stays with its quote line, exactly as today.
- Answered, held or withdrawn: the newest renders the result line.
- The answered-card record keeps its place at answer time. While that record
  is rendered, the message's answered line is skipped, the same way a
  `cardReply` line yields to it. When the record is not rendered (before the
  loaded range, or past the newest 30), the message shows the answered line.

A tap on the question title opens the card in Work by question ID.

## Phones

iOS and Android decode `card` as optional on publications, resolve it through
their existing open-card list and ask read, and reuse their card button view
and card-reply line view under the message bubble. Same states, same "one
place per card" rules. Older app builds ignore the field and keep the open row.

## Neo prompt guidance

Ships with the server slice, in `neo.publication.publish.md`:

> When the message asks the human to answer or press a card, set
> `card.questionId` to that open card's ID. The chat shows the card's buttons
> under the message, so do not repeat the options in text. Name one card only,
> from this conversation. `unknown_card` or `card_not_open` means drop the
> field or ask a new card, then retry the same requestId.

## Slices

1. Daemon, shared and prompt: draft field, stored field, the gate and the
   guidance.
2. Web: resolver generalization, the card under the message, row hiding.
   It follows the web slice of answered-card records, which adds the answer
   entry the record-wins rule needs.
3. iOS, then Android, each after its own answered-card records slice.

## Acceptance

- **Gate:** an open card of this conversation is accepted and stored with its
  `askId`; another conversation's card, a standalone question and an unknown
  ID return `unknown_card`; answered, retired and held cards return
  `card_not_open`; an identical retry after the card is answered returns the
  stored publication.
- **Isolated daemon and web journey**
  (`.claude/skills/verify/journeys/message-card-reference.md`): Neo asks a
  yes/no card, then publishes a message naming it. The buttons show under the
  message and the old row is gone. A human message follows; then Confirm is
  pressed. The answer record sits after the human message and the publication
  shows no buttons and no second answered line. Two messages name two cards
  retired into the same open replacement: only the newer shows buttons; the
  older shows the chip, and tapping it opens the card in Work. After the card
  is answered, the chip is gone and the answer record sits at answer time. A
  question named first by a `cardReply` and then by a `card` message, with its
  answer record past the newest 30, shows one answered line, under the newer
  message, and the quote still jumps. A card retired without replacement shows
  the withdrawn line. Screenshots in en and zh-Hans.
- **Phones:** the same flow through each app's verify skill.
