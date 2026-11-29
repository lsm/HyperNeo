# Show a card reply inside the card, not as a separate notice

Open questions now appear in the chat on web and iOS. When Neo answers a human
message with a question, the chat also shows the separate notice
**“我给你回了 · 查看卡片”** right next to the same question. The question is
shown twice, and the card itself does not say which message it answers.

**Decision:** stop rendering the notice as its own bubble. The question card
quotes the message it answers. Once the question leaves the chat, one faint
line stays where the notice was. Only display changes, on web and iOS.

## What stays

The daemon keeps writing the `cardReply` publication exactly as today
([card-reply notice](neo-card-reply-chat-notice.md)). It marks the human
message as replied and links the question to that message. No daemon, schema
or RPC change.

## Display rule

Each `cardReply` publication resolves to its current question (following
`replacedBy`, as the notice already does). Then:

- **Question open and shown in chat:** the publication renders nothing. The
  question card shows one quote line above its title,
  `回复：<the human's words>`, using the first `sourceMessageIds` entry. It
  reuses the existing message reply quote, so tapping it jumps to that message.
  If that message is not loaded, the card shows no quote line.
- **Question closed** (answered, retired, held, or no longer found): the
  publication renders as one faint, non-bubble line at its own position:
  `问：<question title> · 你选了：<answer>`. Held shows `已收起` and retired
  without an answer shows `已收回` in place of the answer. If the question is not
  found, the line shows only the title. The line is plain text, not a link.

English strings: `Re: <words>`, `Asked: <title> · You chose: <answer>`,
`Set aside`, `Withdrawn`. The old `chat.cardReply` string is removed.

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
  问：要先跑冒烟再发吗？ · 你选了：1（先跑）              (faint text, no bubble)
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

- Web, `packages/web/src/neo/`: `NeoPublicConversation.tsx` (the `cardReply`
  branch and `ChatQuestionRow`), `public-conversation.ts` (question → source
  message lookup, closed-line text), and the zh-Hans/en i18n strings.
- iOS app: the chat message view's card-reply link becomes the faint line, and
  the in-chat question row gains the quote line. Both read the same
  `cardReply` metadata the app already parses.

**Acceptance:** with an open question that answers a human message, the chat
shows the question once, with the quote line, and no notice bubble. After
answering, holding or retiring it, the chat shows one faint line with the
question and the choice. Reload keeps the same result. This PR changes only
this design; runtime behavior is unverified.
