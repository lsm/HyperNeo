# Show a card reply inside the card, not as a separate notice

Open questions now appear in the chat on web and iOS. When Neo answers a human
message with a question, the chat also shows the separate notice
**“我给你回了 · 查看卡片”** right next to the same question. The question is
shown twice, and the card itself does not say which message it answers.

**Decision:** stop rendering the notice as its own bubble. The question card
quotes the message it answers. Once the question leaves the chat, one faint
line stays where the notice was. Web and iOS change how they show it; the
daemon gains one small write so the card can find its message.

## What stays

The daemon keeps writing the `cardReply` publication exactly as today
([card-reply notice](neo-card-reply-chat-notice.md)). It still marks the human
message as replied. No schema or RPC change.

## Data paths

**Open card → the message it answers.** The card must not depend on its
`cardReply` publication being loaded, because chat history is paged and a
replacement question can be newer than the publication. Instead the question
itself carries the IDs. Questions already store `replyTo` (`reply_to_json`), and
open questions reach both clients in full through the snapshot. Today `replyTo`
holds only the IDs Neo passed explicitly. When `neo.question.ask` resolves a
card-reply context, it writes that context's `sourceMessageIds` into the
question's `replyTo` (this also covers the consumed-input fallback). A
replacement is written from a new draft, so the same step picks its `replyTo`:
the new card-reply context's IDs when the replacing call has one (an explicitly
different reply wins), otherwise the replaced question's `replyTo`. Older
questions written before this change have no IDs and show no quote line; there
is no backfill.

**Closed line → what was asked and chosen.** The snapshot keeps only open
questions in full; closed ones are just `questionRefs` (ID and `replacedBy`).
For each `cardReply` publication in loaded history whose question is not open
in the snapshot, the client reads the existing `neo.ask.read {askId}`. It
returns the full entry, including answered and retired questions. The client
keeps the last entry per ask ID in memory and follows `replacedBy` inside it.
Whenever a snapshot shows a question of that ask leave the snapshot's open
questions (answered, retired, or replaced), the client drops the cached entry
and reads the ask again. A held question stays among them with `heldAt`, so
its line comes from the snapshot, and answering it later triggers the re-read. A read is also
repeated when the resolved question is missing from the cached entry. One read
per ask is in flight at a time, and a failed or still-stale read waits for the
next snapshot change, so this cannot loop. iOS calls the same operation
through its existing hub invoke.

**iOS model.** The app's ask-entry question model does not decode `replyTo`
today. It gains one optional `replyTo: [String]?` field; the snapshot and
`neo.ask.read` both decode into that model.

## Display rule

Each `cardReply` publication resolves to its current question (following
`replacedBy`, as the notice already does). Then:

- **Question open and shown in chat:** the publication renders nothing. The
  question card shows one quote line above its title,
  `回复：<the human's words>`, from the first `replyTo` ID. It reuses the
  existing message reply quote, so tapping it jumps to that message, paging
  back through history the way message quotes already do. If that message is
  not loaded yet, the line reads `回复：你的消息` until it is.
- **Question closed** (answered, retired, held, or no longer found): the
  publication renders as a faint, non-bubble recap at its own position:
  `问：<question title>`, then `你选了：<answer>` on its own line. Held shows `已收起` and retired
  without an answer shows `已收回` in place of the answer. While `neo.ask.read`
  is loading, the line shows only the title stored in the publication text. If
  the read fails or the question is not in the entry, it stays title-only. The
  line is plain text, not a link. When several loaded publications resolve to
  the same question (a replacement that answered another message), only the
  newest one renders the line; the older ones render nothing.

English strings: `Re: <words>`, `Re: your message`,
`Asked: <title>` over `You chose: <answer>`, `Set aside`, `Withdrawn`. The old
`chat.cardReply` string is removed.

## Mockups

Web, question open:

```
                         ┌──────────────────────────────┐
                         │ 发布前要不要先跑一遍冒烟？       │   (human)
                         └──────────────────────────────┘
┌───────────────────────────────────────────┐
│ │ 回复：发布前要不要先跑一遍冒烟？           │   (quote line, muted)
│ 发布 v0.56                                 │
│ 要先跑冒烟再发吗？                         │
│ [ 1 先跑 ]  [ 2 直接发 ]      回复 · 收起   │
└───────────────────────────────────────────┘
```

Web, after the human picks 1:

```
                         ┌──────────────────────────────┐
                         │ 发布前要不要先跑一遍冒烟？       │
                         └──────────────────────────────┘
  问：要先跑冒烟再发吗？                                  (faint text, no bubble)
  你选了：先跑
┌───────────────────────────────────────────┐
│ 好，先跑冒烟。                              │   (Neo's next message)
└───────────────────────────────────────────┘
```

iPhone, question open:

```
┌─────────────────────────────┐
│            ┌──────────────┐ │
│            │ 发布前要不要先 │ │
│            │ 跑一遍冒烟？   │ │
│            └──────────────┘ │
│ ┌─────────────────────────┐ │
│ │ │ 回复：发布前要不要先… │ │
│ │ 发布 v0.56              │ │
│ │ 要先跑冒烟再发吗？      │ │
│ │ ( 先跑 )  ( 直接发 )    │ │
│ └─────────────────────────┘ │
└─────────────────────────────┘
```

iPhone, after the answer:

```
┌─────────────────────────────┐
│            ┌──────────────┐ │
│            │ 发布前要不要先 │ │
│            │ 跑一遍冒烟？   │ │
│            └──────────────┘ │
│  问：要先跑冒烟再发吗？       │
│  你选了：先跑                │  (faint, caption size)
│ ┌─────────────────────────┐ │
│ │ 好，先跑冒烟。          │ │
│ └─────────────────────────┘ │
└─────────────────────────────┘
```

## Where it changes

- Daemon: `packages/daemon/src/lib/neo/question-operations.ts`, where
  `neo.question.ask` builds the question draft, sets `replyTo` from the
  card-reply context, or from the replaced question when there is none.
- Web, `packages/web/src/neo/`: `NeoPublicConversation.tsx` (the `cardReply`
  branch and `ChatQuestionRow`), `public-conversation.ts` (closed-line text),
  `NeoLive.tsx` (reuse `loadNeoAskDetails` for the closed-line read), and the
  zh-Hans/en i18n strings.
- iOS app: the chat message view's card-reply link becomes the faint line, the
  in-chat question row gains the quote line, the question model decodes
  `replyTo`, and the API layer adds a `neo.ask.read` call.

**Acceptance:** with an open question that answers a human message, the chat
shows the question once, with the quote line, and no notice bubble. After
answering, holding or retiring it, the chat shows one faint line with the
question and the choice. Reload keeps the same result, including when the
publication or the source message is outside the first loaded page. This PR
changes only this design; runtime behavior is unverified.
