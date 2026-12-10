import { describe, expect, test } from 'bun:test';
import { planRequestReplyRoute } from '../../../../src/lib/neo/request-reply-route.ts';

const reply = { todoId: 'todo-1', from: 'neo', text: 'Your request is complete.' };
const idempotencyKey = 'neo-request-reply:todo-1';
const claudeCodeId = '00000000-0000-4000-8000-000000000001';

describe('planRequestReplyRoute', () => {
  test.each(['local-session', 'claude-desktop:local_fixture'])(
    'replies to local session %s through message.send',
    (to) => {
      expect(planRequestReplyRoute({ ...reply, to }, true)).toEqual({
        verb: 'message.send',
        input: {
          sessionId: to,
          idempotencyKey,
          message: { type: 'user', message: { content: reply.text }, parent_tool_use_id: null },
        },
      });
    }
  );

  test.each([
    { adapter: 'claude-code', id: claudeCodeId },
    { adapter: 'claude-desktop', id: 'local_fixture' },
  ])('sends a notice to $adapter through work.send', (ref) => {
    expect(planRequestReplyRoute({ ...reply, to: `${ref.adapter}:${ref.id}` }, false)).toEqual({
      verb: 'work.send',
      ref,
      input: { ref, notice: true, message: reply.text, idempotencyKey },
    });
  });

  test('routes a remote Claude reply to its daemon with the supplied key', () => {
    const to = `daemon:peer::session:claude-code%3A${claudeCodeId}`;
    const ref = { adapter: 'claude-code', id: claudeCodeId, daemon: 'peer' };
    expect(planRequestReplyRoute({ ...reply, to, key: 'reply-key' }, false)).toEqual({
      verb: 'work.send',
      ref,
      input: { ref, notice: true, message: reply.text, idempotencyKey: 'reply-key' },
    });
  });

  test('marks a reply to a Neo on another daemon as a done report', () => {
    const to = 'daemon:peer::session:neo:requester';
    expect(planRequestReplyRoute({ ...reply, to }, false)).toEqual({
      verb: 'message.send',
      input: {
        sessionId: to,
        idempotencyKey,
        kind: 'done',
        message: { type: 'user', message: { content: reply.text }, parent_tool_use_id: null },
      },
    });
  });

  test('routes a non-Claude adapter address through message.send', () => {
    const to = 'codex-desktop:thread';
    expect(planRequestReplyRoute({ ...reply, to }, false)).toEqual({
      verb: 'message.send',
      input: {
        sessionId: to,
        idempotencyKey,
        message: { type: 'user', message: { content: reply.text }, parent_tool_use_id: null },
      },
    });
  });
});
