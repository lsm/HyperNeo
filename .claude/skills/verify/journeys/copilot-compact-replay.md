# Copilot monthly quota during compaction

Run the [fallback journey](fallback-query-wait.md) with `--compact`. The isolated
daemon starts on Copilot GPT-5.3 Codex. Its scripted SDK reports monthly quota
exhaustion. Copilot GPT-5.4 is available and first in the fallback list.

Check the compact evidence for exactly two starts. The second must use Anthropic
Sonnet, skipping GPT-5.4. Both inputs must carry the same command ID and content,
with one compact boundary and an idle session at the end.
