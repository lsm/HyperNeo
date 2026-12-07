import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = process.argv.at(-1)!;
const base = Date.now() - 3 * 3_600_000;
const at = (m: number) => new Date(base + m * 60_000).toISOString();
const line = (v: unknown) => `${JSON.stringify(v)}\n`;
const write = (path: string, text: string) => {
  mkdirSync(join(home, path, '..'), { recursive: true });
  writeFileSync(join(home, path), text);
};
const claude = (sessionId: string, m: number, output: number) =>
  write(
    `.claude/projects/-fixture/${sessionId}.jsonl`,
    line({
      type: 'assistant',
      timestamp: at(m),
      sessionId,
      requestId: `r-${sessionId}`,
      message: {
        id: `msg-${sessionId}`,
        model: 'claude-opus-5-5',
        usage: { input_tokens: 300, cache_read_input_tokens: 9000, output_tokens: output },
      },
    })
  );
claude('s-hyperneo', 1, 100);
claude('s-code', 3, 400);
claude('s-neo', 64, 800);
claude('s-mine', 125, 1600);
const codex = (id: string, model: string, m: number, last: Record<string, number>) =>
  write(
    `.codex/sessions/fixture/rollout-${id}.jsonl`,
    [
      line({ timestamp: at(m), type: 'session_meta', payload: { id } }),
      line({ timestamp: at(m), type: 'turn_context', payload: { model } }),
      line({
        timestamp: at(m + 1),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { total_tokens: 1 }, last_token_usage: last },
        },
      }),
    ].join('')
  );
codex('rollout-codex', 'gpt-6.1', 6, { input_tokens: 6000, cached_input_tokens: 1000, output_tokens: 3200 });
codex('rollout-nocache', 'gpt-oss-local', 70, { input_tokens: 500, output_tokens: 50 });
