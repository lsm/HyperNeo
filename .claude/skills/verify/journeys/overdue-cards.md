# One-day cards

When Neo has not moved a step, closed a finished matter or followed up on a
message for a day, the human gets one button card in their language.
`neo-turn-beat.md` covers when the cards open. This journey covers how they read
and what the buttons do.

Build web, launch a fresh run and then:

```bash
NODE_PATH=<playwright modules> VERIFY_BROWSER=<Chromium executable> \
  node .claude/skills/verify/overdue-cards-web.mjs <port> "$RUN"
```

It seeds the cards through the production writer, plus one free-text card as
stored before the fixed kinds. It raises that older card in chat, the way the
sweep does when a matter already has an open card, and reads the chat message in
both languages. It reads the cards in English and Chinese at desktop
and phone widths, then presses each Chinese button. The stored answers stay
English, and Neo's session is told which step, matter or message to act on. Each
answered card then shows the Chinese button text in chat and in Work. The
older card still takes a typed answer. A sent reply to the chat message quotes it in
Chinese. Look at
`evidence/overdue-raised-*.png`, `evidence/overdue-cards-*.png` and `evidence/overdue-answered-*.png`.
