# Usage parsers match the stores they read

The pure usage functions in `packages/daemon/src/lib/usage/` must count each
model call once and match totals read straight from the runtime's own store.
This journey reads real stores, so it never writes to them. Pick a finished
Claude transcript (not one still being written), a bridged transcript (assistant
lines with a `gpt-` model and no `requestId`), and a Codex rollout.

```sh
C=<claude transcript.jsonl>; B=<bridged transcript.jsonl>; X=<rollout-*.jsonl>

# Independent totals with jq, skipping what the parsers skip: lines without a
# session, message id or input count, synthetic messages, repeated Codex totals,
# and Codex zero-usage reset markers.
cat "$C" "$B" | jq -sc '[.[] | select(.type=="assistant" and .sessionId!=null and .message.id!=null
  and .message.usage.input_tokens!=null and .message.model!="<synthetic>")]
  | unique_by([.sessionId,.message.id,.requestId])
  | {calls:length, output:(map(.message.usage.output_tokens)|add),
     cacheRead:(map(select(.requestId!=null)|.message.usage.cache_read_input_tokens)|add)}'
jq -sc '[.[] | select(.type=="event_msg" and .payload.type=="token_count"
    and .payload.info.last_token_usage.input_tokens!=null)]
  | group_by(.payload.info.total_token_usage.total_tokens) | map(.[0])
  | map(select(.payload.info.last_token_usage | .input_tokens>0 or .output_tokens>0))
  | {calls:length, output:(map(.payload.info.last_token_usage.output_tokens)|add)}' "$X"

# The same through the parsers. $C twice stands for two drivers sharing a session.
bun .claude/skills/verify/usage-store-tally.ts "$C" "$C" "$B" "$X" \
  | jq -c '.summary | group_by(.group)[] | {group:.[0].group, calls:(map(.calls)|add),
      output:(map(.output)|add), cacheRead:(map(.cacheRead//0)|add)}'
bun .claude/skills/verify/usage-store-tally.ts "$B" | jq -c '.summary[] | {cacheRead, cacheHitRate}'
```

Pass: per source, calls, output and cache read equal the jq totals; passing `$C`
twice does not change them; the bridged transcript alone shows `cacheRead: null`
and `cacheHitRate: null`, not 0. The Codex jq groups by running total, so on a
rollout whose total was reset (the parser's `resets` count above 0) two calls can
share a total; there, expect the parser to count more.
