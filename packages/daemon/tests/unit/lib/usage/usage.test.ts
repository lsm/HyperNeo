import { describe, expect, it } from 'vitest';
import {
  callKey,
  type CodexParseState,
  parseClaudeUsage,
  parseCodexUsage,
  summarizeUsage,
  type UsageCall,
  type UsageCompaction,
  type UsageEvent,
  type UsageRow,
} from '../../../../src/lib/usage/index.ts';

const line = (value: unknown) => JSON.stringify(value);

function claudeAssistant(opts: {
  session: string;
  messageId: string;
  requestId: string | null;
  at: string;
  model?: string;
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  thinking?: number;
}) {
  return line({
    type: 'assistant',
    timestamp: opts.at,
    sessionId: opts.session,
    requestId: opts.requestId,
    message: {
      id: opts.messageId,
      model: opts.model ?? 'claude-opus-5-5',
      usage: {
        input_tokens: opts.input,
        cache_creation_input_tokens: opts.cacheWrite,
        cache_read_input_tokens: opts.cacheRead,
        output_tokens: opts.output,
        output_tokens_details: { thinking_tokens: opts.thinking ?? 0 },
      },
    },
  });
}

// One Claude transcript as the CLI stores it: one call written as two lines
// (one per content block), a second call, then a compaction.
const SHARED_CLAUDE_TRANSCRIPT = [
  line({ type: 'user', sessionId: 's-claude', timestamp: '2026-12-01T10:00:00.000Z' }),
  claudeAssistant({
    session: 's-claude',
    messageId: 'msg_1',
    requestId: 'req_1',
    at: '2026-12-01T10:00:01.000Z',
    input: 2,
    cacheWrite: 20_000,
    cacheRead: 600,
    output: 45,
    thinking: 41,
  }),
  claudeAssistant({
    session: 's-claude',
    messageId: 'msg_1',
    requestId: 'req_1',
    at: '2026-12-01T10:00:01.002Z',
    input: 2,
    cacheWrite: 20_000,
    cacheRead: 600,
    output: 45,
    thinking: 41,
  }),
  claudeAssistant({
    session: 's-claude',
    messageId: 'msg_2',
    requestId: 'req_2',
    at: '2026-12-01T10:20:00.000Z',
    input: 4,
    cacheWrite: 1_000,
    cacheRead: 20_600,
    output: 400,
  }),
  line({
    type: 'assistant',
    timestamp: '2026-12-01T10:21:00.000Z',
    sessionId: 's-claude',
    requestId: null,
    message: {
      id: 'synthetic-1',
      model: '<synthetic>',
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  }),
  line({
    type: 'system',
    subtype: 'compact_boundary',
    timestamp: '2026-12-01T10:30:00.000Z',
    sessionId: 's-claude',
    compactMetadata: { trigger: 'auto', preTokens: 190_000, postTokens: 4_000 },
  }),
];

// The Anthropic-to-Codex bridge: the CLI writes cache fields as 0 and no request
// id, because the Responses API answer never carried them.
const BRIDGED_CLAUDE_TRANSCRIPT = [
  claudeAssistant({
    session: 's-bridged',
    messageId: 'msg_b1',
    requestId: null,
    at: '2026-12-01T10:05:00.000Z',
    model: 'gpt-6.1-sol',
    input: 11_842,
    cacheWrite: 0,
    cacheRead: 0,
    output: 43,
  }),
];

function codexTokenCount(at: string, total: number, last: Record<string, number>) {
  return line({
    type: 'event_msg',
    timestamp: at,
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { total_tokens: total },
        last_token_usage: last,
        model_context_window: 475_000,
      },
    },
  });
}

const CODEX_ROLLOUT = [
  line({
    type: 'session_meta',
    timestamp: '2026-12-01T10:00:00.000Z',
    payload: { id: 'rollout-1', originator: 'Codex Desktop' },
  }),
  line({ type: 'turn_context', payload: { model: 'gpt-6.1-terra' } }),
  line({
    type: 'event_msg',
    timestamp: '2026-12-01T10:00:01.000Z',
    payload: { type: 'token_count', info: null },
  }),
  codexTokenCount('2026-12-01T10:00:05.000Z', 23_380, {
    input_tokens: 23_148,
    cached_input_tokens: 13_440,
    cache_write_input_tokens: 0,
    output_tokens: 232,
    reasoning_output_tokens: 7,
  }),
  // Codex repeats a token_count without a new call; the total does not move.
  codexTokenCount('2026-12-01T10:00:06.000Z', 23_380, {
    input_tokens: 23_148,
    cached_input_tokens: 13_440,
    cache_write_input_tokens: 0,
    output_tokens: 232,
    reasoning_output_tokens: 7,
  }),
  line({ type: 'compacted', timestamp: '2026-12-01T10:10:00.000Z', payload: { message: '' } }),
  line({ type: 'turn_context', payload: { model: 'gpt-6.1-sol' } }),
  // An older rollout without cache_write_input_tokens: cache write not reported.
  codexTokenCount('2026-12-01T11:00:00.000Z', 30_000, {
    input_tokens: 6_000,
    cached_input_tokens: 1_000,
    output_tokens: 620,
    reasoning_output_tokens: 20,
  }),
];

function readClaude(lines: string[]): UsageEvent[] {
  return lines.map(parseClaudeUsage).filter((event): event is UsageEvent => event !== null);
}

function readCodex(lines: string[]): UsageEvent[] {
  let state: CodexParseState = {};
  const events: UsageEvent[] = [];
  for (const text of lines) {
    const parsed = parseCodexUsage(text, state);
    state = parsed.state;
    if (parsed.event) events.push(parsed.event);
  }
  return events;
}

const callsOf = (events: UsageEvent[]): UsageCall[] =>
  events.flatMap((event) => (event.kind === 'call' ? [event.call] : []));
const compactionsOf = (events: UsageEvent[]): UsageCompaction[] =>
  events.flatMap((event) => (event.kind === 'compaction' ? [event.compaction] : []));

/** What the unique index keeps: the first row per dedupe key. */
function insertOrIgnore(rows: UsageRow[]): UsageRow[] {
  const kept = new Map<string, UsageRow>();
  for (const row of rows) {
    const key = callKey(row.source, row);
    if (!kept.has(key)) kept.set(key, row);
  }
  return [...kept.values()];
}

describe('parseClaudeUsage', () => {
  it('reads one call per stored line with every token field', () => {
    expect(parseClaudeUsage(SHARED_CLAUDE_TRANSCRIPT[1])).toEqual({
      kind: 'call',
      call: {
        sessionId: 's-claude',
        ref: { messageId: 'msg_1', requestId: 'req_1' },
        at: '2026-12-01T10:00:01.000Z',
        model: 'claude-opus-5-5',
        uncachedInput: 2,
        cacheWrite: 20_000,
        cacheRead: 600,
        output: 45,
        reasoning: 41,
        contextTokens: 20_602,
      },
    });
  });

  it('reads a compaction with its trigger and pre-compaction tokens', () => {
    expect(parseClaudeUsage(SHARED_CLAUDE_TRANSCRIPT[5])).toEqual({
      kind: 'compaction',
      compaction: {
        sessionId: 's-claude',
        at: '2026-12-01T10:30:00.000Z',
        trigger: 'auto',
        preTokens: 190_000,
      },
    });
  });

  it.each([
    ['a user line', SHARED_CLAUDE_TRANSCRIPT[0]],
    ['a synthetic message', SHARED_CLAUDE_TRANSCRIPT[4]],
    ['broken JSON', '{"type":"assist'],
    ['an empty line', ''],
  ])('ignores %s', (_name, text) => {
    expect(parseClaudeUsage(text)).toBeNull();
  });

  it('reports cache as null, not 0, for a bridged call that never carried cache', () => {
    const [event] = readClaude(BRIDGED_CLAUDE_TRANSCRIPT);
    expect(event).toMatchObject({
      kind: 'call',
      call: {
        model: 'gpt-6.1-sol',
        ref: { messageId: 'msg_b1', requestId: null },
        uncachedInput: 11_842,
        cacheWrite: null,
        cacheRead: null,
        contextTokens: 11_842,
      },
    });
  });
});

describe('parseCodexUsage', () => {
  it('turns each new token checkpoint into one call and a compacted line into a compaction', () => {
    const events = readCodex(CODEX_ROLLOUT);
    expect(events).toEqual([
      {
        kind: 'call',
        call: {
          sessionId: 'rollout-1',
          ref: { checkpoint: 23_380 },
          at: '2026-12-01T10:00:05.000Z',
          model: 'gpt-6.1-terra',
          uncachedInput: 9_708,
          cacheWrite: 0,
          cacheRead: 13_440,
          output: 232,
          reasoning: 7,
          contextTokens: 23_148,
        },
      },
      {
        kind: 'compaction',
        compaction: {
          sessionId: 'rollout-1',
          at: '2026-12-01T10:10:00.000Z',
          trigger: null,
          preTokens: 23_148,
        },
      },
      {
        kind: 'call',
        call: {
          sessionId: 'rollout-1',
          ref: { checkpoint: 30_000 },
          at: '2026-12-01T11:00:00.000Z',
          model: 'gpt-6.1-sol',
          uncachedInput: 5_000,
          cacheWrite: null,
          cacheRead: 1_000,
          output: 620,
          reasoning: 20,
          contextTokens: 6_000,
        },
      },
    ]);
  });

  it('returns a new state without changing the one it was given', () => {
    const state: CodexParseState = {};
    parseCodexUsage(CODEX_ROLLOUT[0], state);
    expect(state).toEqual({});
  });
});

describe('callKey', () => {
  it('keys a Claude call by source, session, message id and request id', () => {
    const [call] = callsOf(readClaude(SHARED_CLAUDE_TRANSCRIPT));
    expect(callKey('claude', call)).toBe(callKey('claude', { ...call }));
    expect(callKey('claude', call)).not.toBe(callKey('codex', call));
    expect(callKey('claude', call)).not.toBe(
      callKey('claude', { ...call, ref: { messageId: 'msg_1', requestId: 'req_other' } })
    );
    expect(callKey('claude', call)).not.toBe(callKey('claude', { ...call, sessionId: 's-other' }));
  });

  it('keys a Codex call by rollout id and token checkpoint', () => {
    const [call] = callsOf(readCodex(CODEX_ROLLOUT));
    expect(callKey('codex', call)).not.toBe(callKey('codex', { ...call, ref: { checkpoint: 1 } }));
  });
});

describe('one ledger across drivers', () => {
  // HyperNeo's Claude session and a Claude Code worker read the same transcript;
  // a Codex Desktop worker writes its own rollout; a bridged session lives only in
  // its Claude transcript. All active in the same hour.
  const asRows = (source: 'claude' | 'codex', events: UsageEvent[], attribution: string | null) =>
    callsOf(events).map((call): UsageRow => ({ ...call, source, attribution }));

  const hyperneoReads = asRows('claude', readClaude(SHARED_CLAUDE_TRANSCRIPT), 'worker:a');
  const claudeCodeReads = asRows('claude', readClaude(SHARED_CLAUDE_TRANSCRIPT), 'worker:a');
  const bridgedReads = asRows('claude', readClaude(BRIDGED_CLAUDE_TRANSCRIPT), null);
  const codexReads = asRows('codex', readCodex(CODEX_ROLLOUT), 'worker:b');
  const ledger = insertOrIgnore([
    ...hyperneoReads,
    ...claudeCodeReads,
    ...bridgedReads,
    ...codexReads,
  ]);
  const compactions = [
    ...compactionsOf(readClaude(SHARED_CLAUDE_TRANSCRIPT)).map((c) => ({
      ...c,
      source: 'claude' as const,
      attribution: 'worker:a',
    })),
    ...compactionsOf(readCodex(CODEX_ROLLOUT)).map((c) => ({
      ...c,
      source: 'codex' as const,
      attribution: 'worker:b',
    })),
  ];

  it('counts a call that two drivers read, or that spans two stored lines, once', () => {
    expect(hyperneoReads).toHaveLength(3);
    expect(ledger).toHaveLength(2 + 1 + 2);
    expect(insertOrIgnore([...ledger, ...ledger])).toEqual(ledger);
  });

  it('sums each source to the totals its store holds', () => {
    const bySource = summarizeUsage(ledger, { bucket: 'day', groupBy: 'source', compactions });
    expect(bySource).toEqual([
      {
        bucket: '2026-12-01T00:00:00.000Z',
        group: 'claude',
        calls: 3,
        uncachedInput: 2 + 4 + 11_842,
        cacheWrite: 21_000,
        cacheRead: 21_200,
        output: 45 + 400 + 43,
        reasoning: 41,
        cacheHitRate: 21_200 / (6 + 21_000 + 21_200),
        contextMedian: 20_602,
        contextP90: 21_604,
        compactions: 1,
        weightedInput: 11_848 + 21_000 * 1.25 + 21_200 * 0.1,
      },
      {
        bucket: '2026-12-01T00:00:00.000Z',
        group: 'codex',
        calls: 2,
        uncachedInput: 14_708,
        cacheWrite: 0,
        cacheRead: 14_440,
        output: 852,
        reasoning: 27,
        cacheHitRate: 14_440 / (14_708 + 14_440),
        contextMedian: 6_000,
        contextP90: 23_148,
        compactions: 1,
        weightedInput: 14_708 + 14_440 * 0.1,
      },
    ]);
  });

  it('shows a model that never reports cache as not reported, not 0%', () => {
    const byModel = summarizeUsage(ledger, { bucket: 'day', groupBy: 'model', compactions });
    const bridged = byModel.find((row) => row.group === 'gpt-6.1-sol' && row.calls === 2);
    expect(bridged).toMatchObject({ cacheWrite: null, cacheRead: 1_000 });
    const onlyBridged = summarizeUsage(insertOrIgnore(bridgedReads), {
      bucket: 'day',
      groupBy: 'model',
    });
    expect(onlyBridged[0]).toMatchObject({ cacheWrite: null, cacheRead: null, cacheHitRate: null });
  });

  it('groups by attribution, calling a session that joins to nothing the human’s', () => {
    const groups = summarizeUsage(ledger, {
      bucket: 'day',
      groupBy: 'attribution',
      compactions,
    }).map((row) => [row.group, row.calls, row.compactions]);
    expect(groups).toEqual([
      ['human', 1, 0],
      ['worker:a', 2, 1],
      ['worker:b', 2, 1],
    ]);
  });

  it('gives the same raw totals for hourly, daily, weekly and monthly buckets', () => {
    const total = (bucket: 'hour' | 'day' | 'week' | 'month') => {
      const rows = summarizeUsage(ledger, { bucket, groupBy: 'source', compactions });
      return {
        buckets: rows.length,
        calls: rows.reduce((sum, row) => sum + row.calls, 0),
        output: rows.reduce((sum, row) => sum + row.output, 0),
        compactions: rows.reduce((sum, row) => sum + row.compactions, 0),
      };
    };
    expect(total('hour')).toEqual({ buckets: 3, calls: 5, output: 1_340, compactions: 2 });
    for (const bucket of ['day', 'week', 'month'] as const) {
      expect(total(bucket)).toEqual({ buckets: 2, calls: 5, output: 1_340, compactions: 2 });
    }
  });

  it('starts week buckets on Monday and month buckets on the 1st (UTC)', () => {
    const [week] = summarizeUsage(ledger, { bucket: 'week', groupBy: 'source' });
    const [month] = summarizeUsage(ledger, { bucket: 'month', groupBy: 'source' });
    expect(week.bucket).toBe('2026-11-30T00:00:00.000Z');
    expect(month.bucket).toBe('2026-12-01T00:00:00.000Z');
  });
});
