// Read-only tally of real usage stores through the pure usage functions.
// Usage: bun .claude/skills/verify/usage-store-tally.ts <file.jsonl>...
// A path with `rollout-` in its name is a Codex rollout; anything else is a
// Claude transcript. Pass a file twice to see a shared session counted once.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import {
  callKey,
  type CodexParseState,
  parseClaudeUsage,
  parseCodexUsage,
  summarizeUsage,
  type UsageCompactionRow,
  type UsageEvent,
  type UsageRow,
} from '../../../packages/daemon/src/lib/usage/index.ts';

const rows = new Map<string, UsageRow>();
const compactions = new Map<string, UsageCompactionRow>();
let callLines = 0;

for (const path of process.argv.slice(2)) {
  const source = basename(path).startsWith('rollout-') ? 'codex' : 'claude';
  let state: CodexParseState = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    let event: UsageEvent | null;
    if (source === 'codex') {
      const parsed = parseCodexUsage(line, state);
      state = parsed.state;
      event = parsed.event;
    } else {
      event = parseClaudeUsage(line);
    }
    if (event?.kind === 'call') {
      callLines += 1;
      const key = callKey(source, event.call);
      if (!rows.has(key)) rows.set(key, { ...event.call, source, attribution: null });
    } else if (event?.kind === 'compaction') {
      const { sessionId, at } = event.compaction;
      compactions.set(JSON.stringify([source, sessionId, at]), {
        ...event.compaction,
        source,
        attribution: null,
      });
    }
  }
}

const summary = summarizeUsage([...rows.values()], {
  bucket: 'month',
  groupBy: 'source',
  compactions: [...compactions.values()],
});
console.log(JSON.stringify({ callLines, uniqueCalls: rows.size, summary }, null, 2));
