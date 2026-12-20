import { describe, expect, test } from 'bun:test';
import {
  BACKGROUND_IDLE_STOP_MS,
  decideBackgroundIdleStop,
} from '../../../../src/lib/drivers/claude-background-idle-stop';

const now = 10 * BACKGROUND_IDLE_STOP_MS;
const idle = { sessionId: 'cli-1', pid: 7, owner: 'cli', status: 'idle' } as const;
const facts = (
  live: Parameters<typeof decideBackgroundIdleStop>[0]['live'],
  transcriptWrittenAt: number | null = now - BACKGROUND_IDLE_STOP_MS
) => ({ now, live, running: [{ sessionId: 'cli-1', transcriptWrittenAt }] });

describe('decideBackgroundIdleStop', () => {
  test('stops a background Desktop session idle for 30 minutes', () => {
    expect(decideBackgroundIdleStop(facts([idle]))).toEqual(['cli-1']);
    expect(
      decideBackgroundIdleStop(facts([{ ...idle, startedAt: now - BACKGROUND_IDLE_STOP_MS }]))
    ).toEqual(['cli-1']);
  });

  test('is not shadowed by a Desktop spare listed first for the same session', () => {
    const spare = { ...idle, pid: 3, owner: 'desktop', spare: true } as const;
    expect(decideBackgroundIdleStop(facts([spare, idle]))).toEqual(['cli-1']);
  });

  test.each([
    ['written less than 30 minutes ago', facts([idle], now - BACKGROUND_IDLE_STOP_MS + 1)],
    ['its transcript is missing', facts([idle], null)],
    ['it is working', facts([{ ...idle, status: 'busy' }])],
    ['it waits on a question', facts([{ ...idle, prompt: { since: 1 } }])],
    ['Desktop runs it', facts([{ ...idle, owner: 'desktop' }])],
    ['it is not running', facts([])],
    [
      'its last turn asks a question',
      { ...facts([idle]), running: [{ ...facts([idle]).running[0], asksQuestion: true }] },
    ],
    [
      'its process started less than 30 minutes ago',
      facts([{ ...idle, startedAt: now - BACKGROUND_IDLE_STOP_MS + 1 }]),
    ],
  ])('keeps it when %s', (_, input) => {
    expect(decideBackgroundIdleStop(input)).toEqual([]);
  });
});
