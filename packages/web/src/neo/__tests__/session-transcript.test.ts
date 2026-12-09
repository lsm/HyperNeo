import type { ChatMessage } from '@hyperneo/shared';
import { describe, expect, it } from 'vitest';
import { toolKind } from '../NeoSessionSteps.tsx';
import { sessionClock, sessionDuration, sessionItems } from '../session-transcript.ts';

const row = (type: string, uuid: string, content: unknown[], at: number) =>
  ({ type, uuid, timestamp: at * 1000, message: { content } }) as unknown as ChatMessage;
const text = (value: string) => ({ type: 'text', text: value });
const tool = (id: string, command: string) => ({
  type: 'tool_use',
  id,
  name: 'Bash',
  input: { command },
});

describe('sessionItems', () => {
  it('skips subagent and system rows', () => {
    const items = sessionItems([
      {
        ...row('assistant', 's1', [text('inside')], 1),
        parent_tool_use_id: 't1',
      } as unknown as ChatMessage,
      {
        ...row('user', 's2', [text('delivered')], 2),
        inputKind: 'system',
      } as unknown as ChatMessage,
    ]);
    expect(items).toEqual([]);
  });

  it('hides Neo’s turn-end line, but keeps it for other sessions', () => {
    const turn = [row('assistant', 'a1', [text('Published.'), text(' Done. ')], 1)];
    expect(sessionItems(turn, true).map((item) => item.kind)).toEqual([
      { type: 'assistant', text: 'Published.' },
    ]);
    expect(sessionItems(turn).map((item) => item.kind)).toEqual([
      { type: 'assistant', text: 'Published.' },
      { type: 'assistant', text: ' Done. ' },
    ]);
  });
});

describe('sessionDuration and sessionClock', () => {
  it('read naturally', () => {
    expect(sessionDuration(200)).toBe('1s');
    expect(sessionDuration(42_000)).toBe('42s');
    expect(sessionDuration(3_780_000)).toBe('1h 3m');
    expect(sessionClock(42_000)).toBe('0:42');
    expect(sessionClock(725_000)).toBe('12:05');
    expect(sessionClock(3_723_000)).toBe('1:02:03');
  });
});

describe('sessionItems tool results', () => {
  it('marks a call done when its result has no text', () => {
    const items = sessionItems([
      row('assistant', 'a', [tool('t9', 'screenshot')], 1),
      row(
        'user',
        'r',
        [{ type: 'tool_result', tool_use_id: 't9', content: [{ type: 'image' }] }],
        2
      ),
    ]);
    expect(items[0].kind).toMatchObject({ type: 'tool', result: '' });
  });
});

describe('sessionItems tool headers', () => {
  it('titles invoke calls with their operation and keeps the server for other MCP tools', () => {
    const items = sessionItems([
      row(
        'assistant',
        'a',
        [
          {
            type: 'tool_use',
            id: 'i1',
            name: 'mcp__hyperneo-operations__invoke',
            input: { name: 'daemon.session.inspect', input: {} },
          },
          { type: 'tool_use', id: 'm1', name: 'mcp__filesystem__read_file', input: { path: 'a' } },
        ],
        1
      ),
    ]);
    expect(items.map((item) => item.kind)).toMatchObject([
      { type: 'tool', name: 'invoke daemon.session.inspect', summary: '' },
      {
        type: 'tool',
        name: 'read_file',
        tool: 'mcp__filesystem__read_file',
        summary: 'filesystem',
      },
    ]);
    const mcp = items[1].kind;
    if (mcp.type !== 'tool') throw new Error('expected a tool');
    expect(toolKind(mcp.tool ?? mcp.name, false).icon).toBe('puzzle');
  });
});
