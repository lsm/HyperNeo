# A card reply shows inside its card, then as one faint line

Follow shared isolation in `../SKILL.md`. Build `packages/web` for the current
HEAD, then from the worktree root, with a fresh absolute RUN holding `home/`:

```sh
env -i HOME="$RUN/home" NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=error \
  PATH="$RUN/bin:$(dirname "$(command -v bun)"):$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin" \
  NODE_PATH="$NODE_PATH" VERIFY_BROWSER="$VERIFY_BROWSER" \
  bun .claude/skills/verify/card-reply-in-card.ts "$RUN"
```

The helper owns an ephemeral daemon, a guarded static listener and a headless
browser paired through a synthetic code. It sends one human message through
`neo.message.send`, marks it consumed, and asks a Chinese choice question over
the MCP door with that consumed input and no `replyTo`. The stored question
must carry the message ID as `replyTo`, and the daemon still writes the
`cardReply` notice row.

At 402 and 1280 widths the chat shows the question once, quoting
`回复：发布前要不要先跑一遍冒烟？`, with no `我给你回了` bubble. After clicking
`先跑` the card leaves the chat and a faint recap reads `问：要先跑冒烟再发吗？`
with `你选了：先跑` on its own line below. A reload and a fresh 402 page show
the same recap, read back through `neo.snapshot`. Evidence: `open-*.png`,
`closed-*.png`, `reloaded-1280.png`, `browser.json`, `observed.json`.

Held, withdrawn, replaced and title-only lines are covered by the Vitest
contracts in `NeoPublicConversation.test.tsx` and `NeoLiveWorkScenes.test.tsx`.
iOS is not covered here.
