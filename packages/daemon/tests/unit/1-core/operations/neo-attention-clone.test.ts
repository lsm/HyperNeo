import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Session } from '@hyperneo/shared';
import {
  createNeoAttentionClone,
  NEO_CLONE_LIMIT,
} from '../../../../src/lib/neo/attention/clone.ts';
import type { CreateSessionParams } from '../../../../src/lib/session/session-lifecycle.ts';

const neo = {
  id: 'neo:main',
  title: 'Neo',
  workspacePath: '/neo',
  config: {
    model: 'claude-opus-5-5',
    systemPrompt: 'You are Neo',
    allowedTools: [
      'Read',
      'mcp__hyperneo-operations__neo_publish',
      'mcp__hyperneo-operations__invoke',
    ],
  },
} as unknown as Session;
const batch = { text: '# Neo attention round\n- Todo "Release" is still stalled', keys: ['k1'] };

describe('createNeoAttentionClone', () => {
  let created: CreateSessionParams[];
  let briefs: { sessionId: string; from: string; text: string }[];
  let stopped: string[];
  let clone: ReturnType<typeof createNeoAttentionClone>;

  beforeEach(() => {
    vi.useFakeTimers();
    created = [];
    briefs = [];
    stopped = [];
    clone = createNeoAttentionClone({
      neo: () => neo,
      create: async (params) => {
        created.push(params);
        return params.sessionId!;
      },
      brief: async (sessionId, from, text) => {
        briefs.push({ sessionId, from, text });
      },
      stop: async (sessionId) => {
        stopped.push(sessionId);
      },
      failed: (error) => {
        throw error;
      },
    });
  });

  afterEach(() => vi.useRealTimers());

  test('starts one fresh clone of Neo with its model and tools minus chat publish', async () => {
    await clone.start(batch);
    await clone.start({ text: 'another batch', keys: ['k2'] });
    expect(created).toHaveLength(1);
    const [params] = created;
    expect(params.sessionId).toMatch(/^neo:clone:/);
    expect(params).toMatchObject({ parentSessionId: neo.id, workspacePath: '/neo' });
    expect(params.config).toMatchObject({ model: 'claude-opus-5-5', systemPrompt: 'You are Neo' });
    expect(params.config?.allowedTools).toEqual(['Read', 'mcp__hyperneo-operations__invoke']);
    expect(briefs).toEqual([
      {
        sessionId: params.sessionId,
        from: neo.id,
        text: expect.stringMatching(/You are a clone of Neo[\s\S]*still stalled/),
      },
    ]);
    expect(clone.state()).toEqual({ running: true, held: new Set(['k1']) });
  });

  test('unlocks its items when the clone finishes its turn', async () => {
    await clone.start(batch);
    const id = created[0].sessionId!;
    clone.observe(id, 'idle');
    expect(clone.state().running).toBe(true);
    clone.observe(id, 'processing');
    clone.observe('neo:main', 'idle');
    expect(clone.state().running).toBe(true);
    clone.observe(id, 'idle');
    expect(clone.state()).toEqual({ running: false, held: new Set() });
    await vi.advanceTimersByTimeAsync(NEO_CLONE_LIMIT);
    expect(stopped).toEqual([]);
  });

  test('stops a clone after 30 minutes and returns its items', async () => {
    await clone.start(batch);
    clone.observe(created[0].sessionId!, 'processing');
    await vi.advanceTimersByTimeAsync(NEO_CLONE_LIMIT - 1);
    expect(stopped).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(stopped).toEqual([created[0].sessionId]);
    expect(clone.state().running).toBe(false);
    await clone.start(batch);
    expect(created).toHaveLength(2);
  });
});
